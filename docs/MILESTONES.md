# Implementation Milestones (Software Factory Plan)

Each milestone is a self-contained vertical slice with **hard verification gates**. Do not begin milestone `M(n+1)` until all gates for `M(n)` pass cleanly.

---

## M0 — Workspace, Tooling & Font Registry
**Goal:** Establish a rock-solid monorepo with strict TypeScript, linting, bundled open fonts, and test runners.

### Deliverables
- `pnpm` workspace with `packages/core`, `packages/layout`, `packages/pdf`, `packages/templates`, `apps/web`.
- Strict `tsconfig.base.json`, ESLint, Prettier, Vitest, Playwright setup.
- Bundled open-source TTF/OTF fonts in `packages/templates/fonts/` (Inter, Merriweather, Lora, JetBrains Mono — Regular + Bold + Italic) with a `FontRegistry` loader that works identically in Node and Browser via `fontkit`.

### Verification Gates
- `pnpm typecheck` passes with 0 errors.
- `pnpm test` runs Vitest across all packages.
- Unit test verifies `FontRegistry` loads all bundled fonts and returns deterministic advance widths for sample strings.

---

## M1 — Core Document Model, Commands & `.opub` I/O (`@opub/core`)
**Goal:** Implement the complete document data model, validation, undo/redo command engine, and `.opub` ZIP read/write.

### Deliverables
- Zod schemas matching `docs/DOCUMENT_SCHEMA.md` + invariant checker (linked-frame symmetry, cycle detection, referential integrity).
- Unit conversion utilities (`pt`, `in`, `mm`, `cm`).
- Command-based state engine (`DocumentStore`) with atomic `execute`, `undo`, `redo`, and command coalescing.
- `.opub` serializer/deserializer using `fflate` (ZIP with `manifest.json`, `document.json`, `assets/`).

### Verification Gates
- 100% unit test pass on schema validation, invariant rejection tests (cycles, dangling refs), unit round-trips, and undo/redo symmetry property tests.
- Round-trip test: create complex document with image asset → serialize to `.opub` Uint8Array → deserialize → deep-equal original document and asset bytes.

---

## M2 — Deterministic Layout Engine (`@opub/layout`)
**Goal:** Build the pure TypeScript text-shaping, wrapping, linked-frame reflow, and smart-snapping engine.

### Deliverables
- `layoutDocument(doc, fontRegistry)` producing positioned `LayoutLine`s and `LayoutGlyphRun`s for every text frame.
- Paragraph styles, alignment (`left`, `center`, `right`, `justify`), line height, paragraph spacing, bullet/numbered lists, multi-column text frames.
- **Linked text frame chains:** Overflow flows cleanly from Frame A → Frame B (same page or different page); sets `hasOverflow` on final frame if text remains.
- **Text wrapping:** `bounding-box` and `top-and-bottom` exclusion zones around higher-z-order shapes/images.
- Dynamic token expansion (`{{pageNumber}}`, `{{pageCount}}`, and mail-merge `{{Field}}`).
- Smart-snapping geometry helper (`computeSnapGuides(movingRect, siblings, pageSetup)`).

### Verification Gates
- Deterministic snapshot tests for:
  - Single-frame justified & multi-column text
  - 3-frame cross-page linked chain with overflow detection
  - Text wrapping around centered and side-aligned obstacle boxes
  - Smart snap guide calculations within snap threshold
- Performance benchmark: laying out a 16-page, 5,000-word newsletter takes `< 50 ms` in Node.

---

## M3 — Print-Accurate PDF Exporter & Imposition (`@opub/pdf`)
**Goal:** Render `Document` + `LayoutResult` into print-ready PDFs with exact parity to the layout engine.

### Deliverables
- `exportToPdf(doc, layoutResult, options)` using `pdf-lib` + `@pdf-lib/fontkit`.
- Renders master pages + page objects in z-order: vector shapes, embedded PNG/JPEG images (with fit/cover clipping), tables, and exact positioned text runs using the same bundled fonts.
- Optional bleed expansion + crop marks.
- **Booklet imposition:** Saddle-stitch 2-up duplex sheet pairing (auto-padded to multiples of 4).
- **N-up sheet export:** Tiled business cards / postcards with cut marks.

### Verification Gates
- Structural PDF tests: inspect output PDF with `pdf-lib` to verify exact page count, page dimensions in `pt`, and embedded fonts.
- Booklet math unit tests for 4, 6, 8, and 12 pages.
- **Visual raster gate:** Render golden fixture PDFs to PNG via `pdfjs-dist` and verify non-blank, expected dimensions, and golden image match.

---

## M4 — Interactive Web Editor MVP (`apps/web`)
**Goal:** Build the core desktop publishing UI with live canvas, direct manipulation, rulers, and inspector.

### Deliverables
- App shell: top toolbar, left Pages/Layers rail, center infinite pasteboard canvas (pan/zoom, rulers, margins, bleed, guides), right contextual Properties Inspector.
- SVG-based page renderer driven directly by `LayoutResult`.
- Create, select, multi-select, move, resize, rotate, group/ungroup, lock, and z-order shapes, images, tables, and text frames.
- Live smart alignment guides while dragging/resizing.
- Interactive text editing overlay (hidden `<textarea>` + exact `LayoutResult` caret & selection rects) supporting formatting toolbar and live linked-frame reflow.
- UI button on overflow badge (`+`) to click-link a text frame to another text frame.
- Undo/Redo, Copy/Paste/Duplicate, keyboard shortcuts, Autosave to IndexedDB, Open/Save `.opub`, Export PDF dialog.

### Verification Gates
- Playwright E2E suite covering:
  1. Creating a new document, adding a shape + image + text frame, moving/resizing, undoing/redoing.
  2. Linking two text frames across two pages, typing enough text to overflow into page 2, asserting overflow badge clears.
  3. Placing an image with `bounding-box` wrap over a text frame and visually verifying text wraps around it.
  4. Exporting PDF from the UI and verifying downloaded PDF bytes are valid and match canvas layout.
- Zero console errors or uncaught page exceptions across all E2E runs.

---

## M5 — Master Pages, Templates & Mail Merge
**Goal:** Deliver the signature Microsoft Publisher productivity features.

### Deliverables
- Master Pages panel: edit master page with `{{pageNumber}}` / `{{pageCount}}`, assign to pages.
- 8+ polished built-in templates in `packages/templates` (Blank Letter/A4, Tri-Fold Brochure, 4-Page Newsletter, Event Flyer, 10-up Business Cards, Greeting Card, Certificate, Postcard) + Template Picker modal on startup.
- CSV Mail Merge panel: upload `.csv`, insert `{{Column}}` tokens, toggle Preview Mode with record navigation, export merged multi-page PDF.

### Verification Gates
- Every bundled template passes strict Zod schema validation, lays out with zero unintended overflow, and exports a clean PDF.
- Playwright E2E test: load Postcard template → upload 5-row CSV → preview record 3 → export merged PDF → verify output PDF has 5 pages (or 10 for front/back) with substituted text.

---

## M6 — Desktop Wrapper (`apps/desktop`) & Release Polish
**Goal:** Package as a Windows desktop application (Windows 10/11 x64) via Tauri v2.

### Deliverables
- Tauri v2 shell wrapping `apps/web` build output.
- Native file open/save dialogs for `.opub` and `.pdf`, file association for `.opub`, native print trigger.
- Export to PNG/JPEG at 72/150/300 DPI.
- Accessibility pass, keyboard shortcut cheat sheet, and user-facing README / contributor docs.

### Verification Gates
- `pnpm build` succeeds cleanly across all workspaces.
- Tauri desktop build compiles and launches cleanly on host OS.
- Full test suite (unit + PDF raster parity + Playwright E2E) passes 100% in CI.

---

## M7 — v1.0 Release Polish & v1.1 Spec Parity

**Goal:** Resolve every bug found in the live `v0.3.0` Windows desktop review and close the remaining v1.0/v1.1 `docs/SPEC.md` gaps. Gate issue: [#476](https://github.com/cybersecllc/open-publisher/issues/476).

**Status (2026-12-26, evening — gate closed):** every deliverable below is closed. [#463](https://github.com/cybersecllc/open-publisher/issues/463) finished with PR [#577](https://github.com/cybersecllc/open-publisher/pull/577) (web: `.opub-template` export/import through the native dialogs, merged `871084c`) and PR [#579](https://github.com/cybersecllc/open-publisher/pull/579) (desktop: `pick_template_open` / `pick_template_save_path` / `read_template` in the Tauri shell, merged `fae3a20`), and its first two bullets had already landed in PR #571. The Windows lane proved the Rust in both runs — `cargo check`, `cargo test`, MSI + NSIS bundle, `.opub` association assertion and launch smoke all inside the job — because this host cannot compile the Tauri crates (`pkg-config` absent), so no Linux-only claim stands in for it. Read from `gh pr view` / `gh run view` and `gh issue list -L 40` on this date.

### Deliverables
- **Live `v0.3.0` desktop & UI fixes:**
  - Auto-updater endpoint (`cybersecllc/open-publisher-releases`), update notice UI, and user-confirmed install command ([#458](https://github.com/cybersecllc/open-publisher/issues/458)).
  - Native window title capability (`core:window:allow-set-title`) and async rejection handling ([#459](https://github.com/cybersecllc/open-publisher/issues/459)).
  - Social pixel page presets vs. raster DPI export parity ([#460](https://github.com/cybersecllc/open-publisher/issues/460)).
  - `@media print` hiding `QuickFormatBar`, `CanvasModeBanner`, `ToastHost`, and ruler corner ([#461](https://github.com/cybersecllc/open-publisher/issues/461)).
  - Styles panel contrast fix, duplicate font-size cleanup, and template `characterStyleId` links ([#462](https://github.com/cybersecllc/open-publisher/issues/462)).
  - Desktop native Save dialogs for PNG/JPEG, mail-merge ZIP, and `.opub-template` ([#463](https://github.com/cybersecllc/open-publisher/issues/463)).
  - Left Studio Rail `Page parts…` wiring and removal of internal issue numbers from tooltips ([#475](https://github.com/cybersecllc/open-publisher/issues/475)).
  - Desktop window close (`X`) unsaved-changes guard and post-save continuation ([#464](https://github.com/cybersecllc/open-publisher/issues/464)).
  - Native Windows title bar Dark/Light theme sync and StatusBar duplicate zoom cleanup ([#465](https://github.com/cybersecllc/open-publisher/issues/465)).
  - Refresh stale `INSTALLERS.md` and `docs/ARCHITECTURE.md` ([#466](https://github.com/cybersecllc/open-publisher/issues/466)).
- **Remaining v1.0/v1.1 spec parity:**
  - Mail merge N-up sheet packing — distinct CSV record per tile for Address Labels & Name Badges ([#467](https://github.com/cybersecllc/open-publisher/issues/467)).
  - Preflight low-resolution image warning (`< 150 DPI` at placed size) ([#468](https://github.com/cybersecllc/open-publisher/issues/468)).
  - Table appearance controls: cell padding, borders, and alternating row shading ([#469](https://github.com/cybersecllc/open-publisher/issues/469)).
  - Standard keyboard shortcuts: `Mod+A`, `Mod+=/-/0`, `Mod+Shift+S` ([#470](https://github.com/cybersecllc/open-publisher/issues/470)).
  - Email Header (`600×200 px`) preset and quarter-fold Greeting Card ([#471](https://github.com/cybersecllc/open-publisher/issues/471)).
  - Generate `preview.png` thumbnail when saving `.opub` archives ([#472](https://github.com/cybersecllc/open-publisher/issues/472)).
  - Build and publish macOS (`.dmg`) and Linux (`.deb` / AppImage) desktop bundles ([#473](https://github.com/cybersecllc/open-publisher/issues/473)).

### Verification Gates
- `pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, and `pnpm test:e2e` pass 100% in CI.
- Windows CI green (`cargo check`, `cargo test`, MSI + NSIS install-verify).
- Gate [#476](https://github.com/cybersecllc/open-publisher/issues/476) closed with evidence per row.

---

## M8 — v1.2 Everyday Authoring Power-Ups

**Goal:** Deliver high-impact authoring tools built directly on the existing single-layout-engine architecture, split into 1–2 deliverable factory slices with non-overlapping file ownership. Gate issue: [#485](https://github.com/cybersecllc/open-publisher/issues/485).

**Status (2026-12-26): closed — gate [#485](https://github.com/cybersecllc/open-publisher/issues/485) was closed on 2026-12-26.** Every deliverable below ([#477](https://github.com/cybersecllc/open-publisher/issues/477)–[#484](https://github.com/cybersecllc/open-publisher/issues/484)) is closed on `main` (PRs #525, #530, #533, #534, #535, #538, #543, #545). Read from `gh issue list -L 40` on this date.

### Deliverables
- **M8.1** — Custom local font import UI (`.ttf`/`.otf` embedded in `.opub` and registered in `FontRegistry`) ([#477](https://github.com/cybersecllc/open-publisher/issues/477)).
- **M8.2** — Recent Documents list in File menu and startup Template Picker ([#478](https://github.com/cybersecllc/open-publisher/issues/478)).
- **M8.3** — Clean Preview Mode toggle (`W` key + toolbar view control) ([#479](https://github.com/cybersecllc/open-publisher/issues/479)).
- **M8.4** — Find & Replace across all pages (`Ctrl/Cmd+F`, `Ctrl/Cmd+H`) with atomic undo ([#480](https://github.com/cybersecllc/open-publisher/issues/480)).
- **M8.5a / M8.5b** — Letter spacing (`letterSpacingPt`) and text case (`textTransform`): Core/Layout/PDF slice ([#481](https://github.com/cybersecllc/open-publisher/issues/481)), then Inspector/QuickFormat UI slice ([#482](https://github.com/cybersecllc/open-publisher/issues/482)).
- **M8.6** — Flip Horizontal & Flip Vertical for shapes and images with PDF parity ([#483](https://github.com/cybersecllc/open-publisher/issues/483)).
- **M8.7** — Color Eyedropper and one-click Format Painter ([#484](https://github.com/cybersecllc/open-publisher/issues/484)).

### Verification Gates
- Every new document field has Zod schema + invariant tests, undo symmetry tests, and PDF parity tests.
- Full CI gate chain (`pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, `pnpm test:e2e`) and Windows CI pass green.
- Gate [#485](https://github.com/cybersecllc/open-publisher/issues/485) closed.

---

## M9 — v1.3 Digital, Print & Content Import Workflows

**Goal:** Expand real-world newsletter, digital flyer, and print-prep workflows while keeping every parser offline, deterministic, and security-hardened. Gate issue: [#493](https://github.com/cybersecllc/open-publisher/issues/493).

**Status (2026-12-26): closed — gate [#493](https://github.com/cybersecllc/open-publisher/issues/493) was closed by the operator on 2026-12-26.** Merged: M9.1a hyperlink core (PR #552) with its M9.1b Inspector/Character UI (PR #557), M9.3 article import core (PR #550), M9.5 spell-check engine (PR #551), M9.4 calendar date math (PR #554) and M9.6 external PDF page (PR #556); [#486](https://github.com/cybersecllc/open-publisher/issues/486), [#487](https://github.com/cybersecllc/open-publisher/issues/487), [#490](https://github.com/cybersecllc/open-publisher/issues/490) and [#492](https://github.com/cybersecllc/open-publisher/issues/492) are closed. The three remaining children — [#488](https://github.com/cybersecllc/open-publisher/issues/488) (export-dialog quality selector), [#489](https://github.com/cybersecllc/open-publisher/issues/489) (import writer dialog) and [#491](https://github.com/cybersecllc/open-publisher/issues/491) (spell-check panel) — closed on 2026-12-26 after a verification pass (PR #572), which added `tests/unit/text-import-flow.test.ts` and the word-list notice assertion in `tests/license.test.ts`; #488's own tests were already in `packages/pdf/test/image-optimize.test.ts`. No M9 issue is open. Read from `gh issue list -L 40` and `gh pr list` on this date.

### Deliverables
- **M9.1a / M9.1b** — Interactive PDF hyperlinks (`https:`/`http:`/`mailto:` and internal page links): Core/PDF slice ([#486](https://github.com/cybersecllc/open-publisher/issues/486)), then Inspector/Character UI slice ([#487](https://github.com/cybersecllc/open-publisher/issues/487)).
- **M9.2** — Email-optimized PDF image compression and downsampling on export ([#488](https://github.com/cybersecllc/open-publisher/issues/488)).
- **M9.3** — Word (`.docx`) and Markdown article import into text frames ([#489](https://github.com/cybersecllc/open-publisher/issues/489)).
- **M9.4** — Dynamic Month/Year Calendar generator and spreadsheet TSV/CSV paste into Tables ([#490](https://github.com/cybersecllc/open-publisher/issues/490)).
- **M9.5** — Offline spell check panel for document stories ([#491](https://github.com/cybersecllc/open-publisher/issues/491)).
- **M9.6** — Place external PDF page as vector artwork asset (`embedPdf`) ([#492](https://github.com/cybersecllc/open-publisher/issues/492)).

### Verification Gates
- Strict URL allowlisting, `.docx`/`.pdf` input size/integrity guards, and deterministic export tests pass.
- Full CI gate chain (`pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, `pnpm test:e2e`) and Windows CI pass green.
- Gate [#493](https://github.com/cybersecllc/open-publisher/issues/493) closed.

---

## M10 — v2.0 Accessibility, Migration & Print Packaging

**Goal:** Deliver strategic v2.0 differentiators for schools, nonprofits, commercial print shops, and Microsoft Publisher migrations. Gate issue: [#498](https://github.com/cybersecllc/open-publisher/issues/498).

**Status (2026-12-27): closed — gate [#498](https://github.com/cybersecllc/open-publisher/issues/498) closed 2026-12-27, all four slices landed (PR #561, #563, #560, #565, #564, #566, #567, #569, #570, #571, #573, #604, #619, #620, #621, #623, #639, #640, #642, #643, #644, #645; coordinator re-ran the full local gate chain — fonts 28/28, typecheck, lint, format, 3467 tests, build — and confirmed Linux CI run 52061985179 and Windows CI run 52061985183 green).** On `main`: M10.1 document metadata, image alt text and PDF structure tagging (#561, #563, #564; `/P` per paragraph block, `/Figure` with `/Alt`, and since #616 `Document → Table → TR → TD` with each cell's text in a `/TD` marked-content sequence, headings tagged `/H1`–`/H6` and lists `/L` with one `/LI` per paragraph since #620, the leading `headerRows` rows of a table tagged `/TH` with `/Scope /Column` inside `/THead` and the rest `/TD` inside `/TBody` since #639, each painted shape marked `/Artifact` since #642 and the print marks since #644); M10.2 `packPrintPackage` and the print-shop `.zip` export action (#560, #565); M10.3a `.pub` core conversion pipeline (#566) — hardened against container bombs and truncated files the same day (#604: one 64 MiB extracted-byte budget per container refusing as `pub-stream-too-large`, `MAX_PUB_STREAM_COUNT` 4096 as `pub-too-many-sectors`, and `MAX_PUB_DIRECTORY_ENTRIES` 8192 / depth 32 as `pub-corrupt-directory`, instead of truncating) — and M10.3b the File → Import Microsoft Publisher UI with its Import Report dialog (#573); the CycloneDX SBOM + `SHA256SUMS.txt` in the Windows release (#567). [#511](https://github.com/cybersecllc/open-publisher/issues/511) closed on 2026-12-26 on the runner's own rehearsal — `workflow_dispatch` with `DRY_RUN: true`, run [51972252849](https://github.com/cybersecllc/open-publisher/actions/runs/51972252849) conclusion success, which wrote and cross-checked the SBOM and `SHA256SUMS.txt` without publishing. What kept the gate open was [#496](https://github.com/cybersecllc/open-publisher/issues/496) having no
real-world `.pub` sample; that turned out not to need the operator — a public Apache-2.0 corpus of
genuine Publisher files (Apache POI's `test-data/publisher`) is committed as fixtures in
`packages/core/test/fixtures/pub/`, and it immediately found two defects the synthetic container could
not: a container bug that refused **every** real file (the first FAT sector is at sector 0) and a
decoder that produced empty text frames because it did not understand Publisher's `CHNKINK ` chunk
directory. PRs #619, #621 and #623 fix all three: real files now import their own words at the page size
the file declares (the A4 fixtures import at A4, not Letter). Frame placement followed in #640 and #643: `decodeEscherShapes` reads the OfficeArt `ClientAnchor`
EMU bounds and `decodeContentsShapeBlocks` the 95/97 `Contents` text-box blocks, while the Quill
`SYID`/`STRS` chunks split the recovered text so each story sits at the rectangle whose shape declares
it (#636, closed) — run character formatting (bold, italic, underline, size, font face from
`STSH`/`FDPC`/`FONT`) followed in #688 and text colour in #691 (through the `PL ` chunk and the Contents
palette), while paragraph formatting (`FDPP`) remains undeclared — the fixtures carry only empty
FDPP blocks — and is named in the `chunk-payload-unsupported` warning. Since then #615 added a `.pub` → layout → PDF round-trip test and
#616 tagged tables in the exported structure tree; [`docs/M10-GATE.md`](M10-GATE.md) assesses the gate
criterion by criterion against `main`.

### Deliverables
- **M10.1** — Accessible / Tagged PDF export, document metadata, and image alt text ([#494](https://github.com/cybersecllc/open-publisher/issues/494)).
- **M10.2** — Pack-and-Go Print Package (`.zip` Collect for Output) ([#495](https://github.com/cybersecllc/open-publisher/issues/495)).
- **M10.3a / M10.3b** — Best-effort legacy Microsoft Publisher (`.pub`) importer: Core conversion pipeline ([#496](https://github.com/cybersecllc/open-publisher/issues/496)), then File Open UI & Import Report dialog ([#497](https://github.com/cybersecllc/open-publisher/issues/497)).

### Verification Gates
- Structural PDF tests verify metadata and `/StructTreeRoot` tagging; `.pub` importer rejects corrupt inputs safely and always outputs schema-valid `.opub` documents.
- Full CI gate chain (`pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, `pnpm test:e2e`) and Windows CI pass green.
- Gate [#498](https://github.com/cybersecllc/open-publisher/issues/498) closed.

## M11: Hardening (no new features)

Status (2026-12-27): **closed.** All four deliverables landed and the gate issue
[#655](https://github.com/cybersecllc/open-publisher/issues/655) is closed: #651 in
[#660](https://github.com/cybersecllc/open-publisher/pull/660), #652 in
[#657](https://github.com/cybersecllc/open-publisher/pull/657), #653 in
[#658](https://github.com/cybersecllc/open-publisher/pull/658), #654 in
[#659](https://github.com/cybersecllc/open-publisher/pull/659). The roadmap ends at M10 and v0.5.0
shipped it; M11 merged after that tag and ships in `v0.6.0` (2026-12-28). It is not a feature
milestone: it is the pass that makes the existing surface
survivable — large documents, hostile inputs, a killed process, and displays that are not at 100%
scaling. Every item is one of those four, and each is proven the same way the rest of this repo
proves things: a guard that fails when the protection is removed.

Gate evidence: every guard was mutation-proved red then green in its PR (quadratic layout regression
-> cold layout 2628.93 ms vs 1800 ms budget; duplicate zip entry accepted -> refusal test fails when
`Object.hasOwn` guard removed; autosave schedule disabled -> all three e2e cases fail at the
`autosave-status` wait; resize delta multiplied by `devicePixelRatio` -> `scaling-125` fails expected
88 ± 0.5 got 94.0 while 1.0 passes); no existing budget was widened (the two CSV timing cases became
a linear-growth shape guard because an absolute wall-clock ceiling measured the runner — the same
2 000 ms number read 2 189 ms on the rig against ~900 ms here); measured numbers are printed in test
logs and failure messages; four defects found here carry LESSONS rules 78-81 and GUARDS rows 78-81;
Linux CI and Windows CI were green on the final tree.

Why these four and not more: they are the failure classes CI structurally cannot see today. The layout
and PDF suites are strong on structure and blind to scale, to adversarial bytes, to process death and
to fractional device pixel ratios.

### Deliverables
- **M11.1** — 100-page performance envelope: seeded fixture, budgets for cold layout, per-edit layout, PDF export and `.opub` parse, in the isolated perf lane ([#651](https://github.com/cybersecllc/open-publisher/issues/651)).
- **M11.2** — Malformed and hostile inputs fail as data, never as a crash: seeded mutation per format, structured refusals, decompression budgets enforced before allocation ([#652](https://github.com/cybersecllc/open-publisher/issues/652)).
- **M11.3** — A killed process must not lose the document: autosave + restore proven by hard reload, clean-close negative case, bounded store ([#653](https://github.com/cybersecllc/open-publisher/issues/653)).
- **M11.4** — Layout integrity at 125%, 150% and 200% display scaling, including print invariance ([#654](https://github.com/cybersecllc/open-publisher/issues/654)).

### Verification Gates
- Every guard is proven to fail when its protection is removed (red then green), with the negative
  control named in the PR.
- No existing budget, threshold or assertion is widened to accommodate a new test.
- Each measured number is printed in the step summary or the failure message, not only asserted.
- A defect found by hardening gets a `LESSONS` entry and a `GUARDS` row in the same PR.
- Full CI gate chain (`pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`,
  `pnpm test`, `pnpm build`, `pnpm test:e2e`) and Windows CI pass green.
