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

**Status (2026-12-26, later that day):** open on one deliverable — [#463](https://github.com/cybersecllc/open-publisher/issues/463), whose fix merged (PR #571) but which stays open until the desktop Save-dialog path is re-verified. [#460](https://github.com/cybersecllc/open-publisher/issues/460) closed with PR #570 (plus the 96 dpi docs note, PR #574) and [#466](https://github.com/cybersecllc/open-publisher/issues/466) with PR #569; every other item below is closed. The gate closes when #463 does. Read from `gh issue list -L 40` on this date.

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

**Status (2026-12-26):** every deliverable below ([#477](https://github.com/cybersecllc/open-publisher/issues/477)–[#484](https://github.com/cybersecllc/open-publisher/issues/484)) is closed on `main`; gate [#485](https://github.com/cybersecllc/open-publisher/issues/485) is open pending its closure review, not pending work. Read from `gh issue list -L 40` on this date.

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

**Status (2026-12-26): closed — gate [#493](https://github.com/cybersecllc/open-publisher/issues/493) was closed by the operator on 2026-12-26.** Merged: M9.1a hyperlink core (PR #552) with its M9.1b Inspector/Character UI (PR #557), M9.3 article import core (PR #550), M9.5 spell-check engine (PR #551), M9.4 calendar date math (PR #554) and M9.6 external PDF page (PR #556); [#486](https://github.com/cybersecllc/open-publisher/issues/486), [#487](https://github.com/cybersecllc/open-publisher/issues/487), [#490](https://github.com/cybersecllc/open-publisher/issues/490) and [#492](https://github.com/cybersecllc/open-publisher/issues/492) are closed. Three children stay open with the remainder of each slice: [#488](https://github.com/cybersecllc/open-publisher/issues/488) (export-dialog quality selector), [#489](https://github.com/cybersecllc/open-publisher/issues/489) (import writer dialog) and [#491](https://github.com/cybersecllc/open-publisher/issues/491) (spell-check panel). Read from `gh issue list -L 40` and `gh pr list` on this date.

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

**Status (2026-12-26, evening): substantially landed (PR #561, #563, #560, #565, #564, #566, #567, #569, #570, #571, #573); gate [#498](https://github.com/cybersecllc/open-publisher/issues/498) open on two operator items.** On `main` that day: M10.1 document metadata, image alt text and PDF structure tagging (#561, #563, #564); M10.2 `packPrintPackage` and the print-shop `.zip` export action (#560, #565); M10.3a `.pub` core conversion pipeline (#566) and M10.3b the File → Import Microsoft Publisher UI with its Import Report dialog (#573); the CycloneDX SBOM + `SHA256SUMS.txt` in the Windows release (#567). What keeps the gate open: [#496](https://github.com/cybersecllc/open-publisher/issues/496) still has no real-world `.pub` sample — everything is proven against the synthetic CFB fixture — and the SBOM workflow's `workflow_dispatch` dry-run rehearsal on the runner has not been run. Both need the operator, not code. Read from `gh issue list -L 40` and `gh pr list` on this date.

### Deliverables
- **M10.1** — Accessible / Tagged PDF export, document metadata, and image alt text ([#494](https://github.com/cybersecllc/open-publisher/issues/494)).
- **M10.2** — Pack-and-Go Print Package (`.zip` Collect for Output) ([#495](https://github.com/cybersecllc/open-publisher/issues/495)).
- **M10.3a / M10.3b** — Best-effort legacy Microsoft Publisher (`.pub`) importer: Core conversion pipeline ([#496](https://github.com/cybersecllc/open-publisher/issues/496)), then File Open UI & Import Report dialog ([#497](https://github.com/cybersecllc/open-publisher/issues/497)).

### Verification Gates
- Structural PDF tests verify metadata and `/StructTreeRoot` tagging; `.pub` importer rejects corrupt inputs safely and always outputs schema-valid `.opub` documents.
- Full CI gate chain (`pnpm fonts:verify`, `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, `pnpm test:e2e`) and Windows CI pass green.
- Gate [#498](https://github.com/cybersecllc/open-publisher/issues/498) closed.
