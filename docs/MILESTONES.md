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
**Goal:** Package as a cross-platform desktop application (Windows, macOS, Linux) via Tauri v2.

### Deliverables
- Tauri v2 shell wrapping `apps/web` build output.
- Native file open/save dialogs for `.opub` and `.pdf`, file association for `.opub`, native print trigger.
- Export to PNG/JPEG at 72/150/300 DPI.
- Accessibility pass, keyboard shortcut cheat sheet, and user-facing README / contributor docs.

### Verification Gates
- `pnpm build` succeeds cleanly across all workspaces.
- Tauri desktop build compiles and launches cleanly on host OS.
- Full test suite (unit + PDF raster parity + Playwright E2E) passes 100% in CI.
