# Technical Architecture — Open Publisher

This architecture is designed for **deterministic screen-to-PDF parity** and **high reliability under autonomous / multi-agent development**.

---

## 1. Core Architectural Principle: Single Layout Engine

The #1 failure mode of web-based desktop publishers is **screen-vs-PDF drift**: rendering text with HTML/CSS in the browser, then re-implementing line wrapping separately in a PDF exporter. Different font metrics and line-breaking rules inevitably cause text to overflow or wrap differently on export.

**Solution:** A pure TypeScript layout engine (`@opub/layout`) computes the exact position of every glyph run / line / box using real OpenType font metrics (`fontkit`).
- **Interactive Canvas (`apps/web`)** renders the `LayoutResult` directly as SVG and overlays a selection, handles and guides layer. Text editing is a caret overlay driven by `LayoutResult` character offsets (`apps/web/src/editing/TextEditingOverlay.tsx`), and printing goes through `printDocument()` (desktop bridge or `window.print()`) plus the `@media print` stylesheet.
- **PDF Exporter (`@opub/pdf`)** consumes the **exact same `LayoutResult`** and emits PDF drawing commands via `pdf-lib` with the exact same embedded font files.

Result: **Pixel-accurate 1:1 parity between canvas and exported PDF**, and the layout engine is 100% unit-testable in Node without a browser.

---

## 2. Tech Stack

| Layer | Technology | Rationale |
| --- | --- | --- |
| Language | TypeScript 6.x (strict mode) | Single language across core, layout, PDF, UI, and tests |
| Monorepo | pnpm workspaces | Fast installs, strict package boundaries |
| UI Framework | React 19 + Vite + Tailwind CSS | Rich ecosystem, fast HMR, easy for agents to generate cleanly |
| State & Undo/Redo | Zustand + Immer + Command Pattern | Atomic undo/redo patches, predictable serializable state |
| Schema & Validation | Zod | Single source of truth for `.opub` validation and TS types |
| Font Metrics & Shaping | `fontkit` (bundled open fonts: Inter, Merriweather, Lora, JetBrains Mono) | Deterministic glyph widths, kerning, ascender/descender in Node & Browser |
| PDF Generation | `pdf-lib` + `@pdf-lib/fontkit` | Pure JS/TS, runs in both browser and desktop, supports font embedding, vector paths, images, and page imposition |
| Archive Format | `fflate` (ZIP) | Lightweight, synchronous/async `.opub` packaging |
| CSV Mail Merge | In-house RFC-4180 parser (`packages/core/src/mailmerge.ts`) | One pure, browser-safe parser with quoted fields, CRLF, BOM and `""` escapes; no extra dependency |
| Desktop Wrapper | Tauri v2 (thin shell) | Small binaries, native file dialogs, local filesystem access, system printing |
| Testing | Vitest + Playwright + `pdfjs-dist` + `@napi-rs/canvas` | Unit tests, E2E UI tests, and automated PDF-to-PNG raster parity checks |

**Unknown font fallback.** A document may name any font family. When the requested family is not registered — neither bundled nor embedded in the `.opub` — `FontRegistry.resolveFace` classifies the name and substitutes a bundled family. The mapping is fixed, part of the format, and reported per requested face as a `font-substituted` layout warning:

| Requested family pattern | Bundled fallback |
| --- | --- |
| `serif`, Times, Georgia, Garamond, Cambria, Liberation Serif, Palatino, Book | Merriweather |
| `monospace`, Courier, Consolas, Mono, Menlo | JetBrains Mono |
| everything else, including `sans-serif` | Inter |

Embedded `font/ttf` / `font/otf` assets are registered under the family, weight and style read from the font's own tables; an embedded face takes precedence over a bundled face of the same family. A corrupt font asset produces a `font-invalid` warning and falls back to this table instead of failing the document. Importing one is an editor action (#477): `apps/web/src/io/documentFonts.ts` declares the picked file as a font asset of the open document and builds the registry from the document's own assets, and `apps/web/src/components/BrandKitPanel.tsx` is where the user picks it. Because the binary travels inside the `.opub`, the font a document was laid out with is the font it opens with on another machine.

---

## 3. Repository Structure

```text
open-publisher/
├── CONTRIBUTING.md         # setup, gate chain, worktree/PR workflow, commit style
├── docs/
│   ├── SPEC.md             # product scope and non-goals (operator-owned)
│   ├── ARCHITECTURE.md     # this document
│   ├── DOCUMENT_SCHEMA.md  # .opub format and model invariants
│   ├── LAYOUT_CONTRACT.md  # exact LayoutResult fields, units and invariants
│   ├── MILESTONES.md       # M0..M10 with hard gates
│   ├── CONTEXT.md          # one-page orientation: read this before touching the repo
│   ├── SHORTCUTS.md        # key map, each row marked implemented / not implemented
│   ├── ACCESSIBILITY.md    # the editor's accessibility audit (no open items) and contrast ledger
│   ├── LESSONS.md          # rules learned, each with the evidence that produced it
│   ├── GUARDS.md           # which lessons are enforced by a command, which are process
│   ├── M5-GATE.md          # gate M5 assessed criterion by criterion
│   ├── M6-GATE.md          # gate M6 (release readiness) assessed criterion by criterion
│   ├── RELEASE.md          # the evidence required before a `v*` tag publishes the `.msi`
│   └── shared-host-perf-guards.md  # why the perf budgets are normalised, and what that misses
├── packages/
│   ├── core/               # Zod model, units, invariants, command/undo engine, mail merge, .opub ZIP I/O
│   │   └── test/fixtures/  # golden .opub documents (newsletter, brochure, mail-merge, overflow)
│   ├── layout/             # measurement, line breaker, styles, chains, wrap, snapping (M2)
│   ├── pdf/                # LayoutResult -> pdf-lib, marks, booklet & N-up imposition; rasteriser (M3)
│   └── templates/          # bundled OFL fonts + FontRegistry; starter templates (M5)
├── apps/
│   ├── web/                # React + Vite editor; SVG canvas, selection, I/O, export UI (M4)
│   └── desktop/            # Tauri v2 shell (M6): window, .opub associations, dialogs, print
├── ci/
│   ├── rig-runner/         # self-hosted GitHub Actions runner for this repo
│   └── issues/             # the v1 issue set as a re-runnable script
├── tests/
│   └── e2e/                # Playwright suites: editor shell, pages, smart guides, file I/O, export
├── package.json
└── pnpm-workspace.yaml
```

The editor UI exists: `apps/web` is a working React editor (M4). `apps/desktop` is a Tauri v2 shell
(window, `.opub` association, native open/save/PDF-save dialogs, desktop open path and print bridge)
whose Rust half is compiled and bundled in Windows CI, and gated on desktop-relevant changes (#124);
`cargo check`/`cargo test` run on every Windows PR. The released v0.3.0 MSI was installed, launched, associated and uninstalled on a clean Windows
machine by the operator on 2026-12-25 (#170), and Windows x64 is the only desktop target in scope:
macOS and Linux bundles are not planned (#473). Shipped:
object creation with z-order/lock/grouping (#27), the caret overlay
(#28), the mail-merge UI (#36), named style editing and the star shape (#51), tables painted and their cells edited on the
canvas (#168 slices 1-3), the editor print trigger (#163), the export presets and the raster export
path — the option model, request builder and run loop in `apps/web/src/export/`, over the browser
rasteriser — which the export dialog offers as controls: a preset selector, an output select
(PDF/PNG/JPEG), a resolution select (72/96/150/300 dpi) and, for PDF output, an image-quality select
(print / compact), executed by `runPlannedExport` (#166, #221).

### 3.1 Walkthrough for a new contributor

Read the stack from the bottom up — it is a pipeline, and the editor is the last layer, not the
first. A document enters as JSON, `@opub/layout` turns it into positions, and two consumers draw those
positions unchanged.

| Package | Owns | Entry point | Must never |
| --- | --- | --- | --- |
| `@opub/core` | Zod schema, invariants, units, named-style cascade, command/undo engine, mail merge (`mailmerge.ts`), `.opub` ZIP I/O | `packages/core/src/index.ts` | Import another `@opub/*` package |
| `@opub/layout` | Measurement, line breaking, linked-frame chains, text wrap, snapping — produces `LayoutResult` | `layoutDocument()` in `packages/layout/src/layout.ts` | Draw anything, know about pixels or PDF |
| `@opub/pdf` | `LayoutResult` → pdf-lib drawing, marks, booklet and N-up imposition — plus the PNG/JPEG rasteriser at `packages/pdf/src/raster.ts`, reachable only as `@opub/pdf/raster` | `exportToPdf()` in `packages/pdf/src/render.ts`; `rasterisePdf()` in `packages/pdf/src/raster.ts` | Re-measure, re-break or re-position a line |
| `@opub/templates` | Bundled OFL fonts ([provenance, pins and licences](../packages/templates/fonts/README.md)) + `FontRegistry`, the built-in document builders | `packages/templates/src/index.ts` | Depend on `@opub/layout` or the UI |
| `@opub/web` | React/Vite editor: renders `LayoutResult` as SVG, owns view state (zoom, pan, selection, guides), routes every mutation through the `@opub/core` command engine, plus `.opub` I/O, autosave, export UI | `apps/web/src/App.tsx`, `useDocumentLayout()` in `apps/web/src/hooks/useDocumentLayout.ts` | Compute layout, wrap text in CSS, mirror layout math, or write to the document outside a command |

The dependency direction is one-way: `apps/web` → `@opub/layout` / `@opub/templates` → `@opub/core`,
with `@opub/pdf` beside layout consuming `LayoutResult` (also → `@opub/core`). `@opub/pdf` imports
`@opub/layout` for types only, so the line breaker never enters the renderer's runtime graph, and
`@opub/layout` imports `@opub/templates` for the `FontRegistry` interface. If you need a new edge
(say, layout importing the PDF constants), stop: the direction is the architecture, and an inverted
import is how parity dies.

**The one-layout-engine rule.** Exactly one function decides where a glyph sits: `layoutDocument()`.
The SVG canvas and the PDF exporter both consume its output. Practical consequences:

- A font size, line height, tracking or wrap change is a `packages/layout` change plus a test — never a
  CSS tweak and never an exporter patch.
- If a number in `LayoutResult` is wrong, fix it in layout; do not compensate in `render.ts`. The
  parity tests (`packages/pdf/test/parity.test.ts`) exist to catch exactly that compensation.
- Run text style is resolved once, by `resolveRunStyle` in `packages/core/src/styles.ts`. The layout
  engine and the PDF exporter read it rather than re-deriving the cascade. The inspector does not
  edit run styles yet, so it does not read it at all — when it does, it must call the resolver, not
  the cascade.

#### How the editor is wired

`apps/web` is presentation plus view state. It never computes geometry and never writes to the
document directly; every change is a typed `Command` applied by the one engine in `@opub/core`.

- **Read path.** `useDocumentLayout()` (`apps/web/src/hooks/useDocumentLayout.ts`) is the only path
  from the UI to `layoutDocument`: it memoises on `(document, registry)` and hands off to the one-slot
  cache, which makes the actual call (`apps/web/src/state/layoutCache.ts:39`). So zooming, panning,
  selecting or dragging the canvas never re-runs layout. `PageCanvas` turns the resulting
  `LayoutResult` into SVG `<text>` at the engine's own `x` / `baselineY` — no CSS wrapping, no
  `<foreignObject>`, no re-measurement (`apps/web/src/canvas/PageCanvas.tsx`, model built by
  `layoutToSvgModel` in `apps/web/src/canvas/model.ts`). A master marked `watermark: true` paints
  its objects first, behind the page's own, at `WATERMARK_OPACITY` (0.15) so the layer reads
  through; a normal master paints fully opaque.
- **Write path.** A pointer gesture or key press ends in
  `useDocumentStore.getState().executeCommand(command)`
  (`apps/web/src/state/documentStore.ts:352`). That store wraps the `@opub/core` `DocumentStore`, which
  applies the command, records inverse patches and coalesces a drag into one undo entry; the store
  then mirrors `document`, `canUndo` and `canRedo` back for React. Drag a handle, drag an object,
  nudge with an arrow key, paste, delete — it is the same `Command` union and the same history.
  `apps/web/src/editing/editor.ts` is the only bridge from the shortcut layer to that history.
- **View state is not document state.** Zoom (10–800 %), pan, grid and guide visibility live beside
  the document (`ZOOM_MIN`/`ZOOM_MAX` in `documentStore.ts:29`) and are applied as one CSS transform
  on the page stack, which is why a pan re-renders no page. Selection is also session state.
- **The surface.** `Pasteboard` owns the pointer gestures (marquee, move, resize, rotate, guide
  drags, wheel zoom/pan) and `PageCanvas` owns image crop mode; `apps/web/src/selection/` holds the
  hit-testing, geometry and snapping maths so both are unit-testable without a DOM.

#### Mail merge (`packages/core/src/mailmerge.ts`)

Four pure operations, exported from the `@opub/core` barrel (`packages/core/src/index.ts:15`) and
browser-safe — no DOM, no `node:` imports:

| Function | Does |
| --- | --- |
| `parseCsv(text)` | RFC 4180 import to `{ headers, rows }`; quoted fields, embedded commas/newlines, CRLF, `""` escapes, UTF-8 BOM. Malformed input throws a `CsvError` naming the row |
| `bindFields(text, record)` | Resolves `{{Field}}` against one record; unknown fields warn and stay literal |
| `expandDocument(doc, table, options?)` | One `Document` per record with story text bound and ids suffixed deterministically (`<id>-r1` …); `options.recordNumbers` expands a 1-based selection (a range or a hand-picked set); `options.suppressBlankParagraphs: false` keeps paragraphs that bind to nothing; pure, so the same input expands byte-identically |
| `listMergeFields(doc)` | The fields the document uses, for a field list |

`{{pageNumber}}` and `{{pageCount}}` are reserved by the paginator and are never treated as merge
fields; `{{{{` escapes a literal `{{`. Only story run text is scanned, never asset ids or geometry.

**Blank-field suppression.** A paragraph made only of merge fields and separators (whitespace and
`, . ; : - / |`) is dropped from a record's document when every field on it is empty or
whitespace-only for that record, so a missing "Address 2" line prints nothing rather than an empty
line. A line is always kept when it carries any other literal text (a label such as `Apt: `), an
unknown field (which stays literal and warns), a reserved layout token, or a `{{{{` escape; only
whole paragraphs are dropped, never individual runs. Suppression is on by default and is switched
off with `expandDocument`'s `suppressBlankParagraphs: false`.

**Record selection.** `expandDocument` expands every row unless `recordNumbers` names a 1-based
selection (a range or a hand-picked set), expanded in the order given. Each document keeps the
`-r<record number>` suffix of its source row, so exporting records 2–4 of 5 yields `-r2`, `-r3`,
`-r4`, and warnings still report the source `recordIndex`. Out-of-range, non-integer or repeated
numbers throw a `RangeError`; an empty selection yields no documents.

The engine and the editor UI are built: `apps/web/src/mailmerge/` wraps `parseCsv` (with a
`CsvError`-to-message result type), previews one record via `expandDocument` on a one-row table
(keeping the record's `-rN` suffix) and exports every record as one combined PDF or a ZIP of
per-record PDFs ([#36](https://github.com/cybersecllc/open-publisher/issues/36)). The export path in
§5.4 consumes already-expanded documents and never binds fields itself. The last piece of #36's
acceptance comment landed as #467: `packSheets` (`packages/core/src/sheetPacking.ts`) is a pure
`(document, records, slotCount)` function that copies consecutive CSV records into consecutive
tiles, so 30 address-label records make one 30-up sheet and 35 make two with the trailing slots
blank. It is idempotent and non-mutating, and both the merged PDF/ZIP export and the record
preview call it.

#### Raster export (`@opub/pdf/raster`)

`rasterisePdf(bytes, { dpi, format })` in `packages/pdf/src/raster.ts:258` renders a PDF to PNG or
JPEG at 72, 96, 150 or 300 dpi. It rasterises the PDF that `exportToPdf()` produced, so it re-flows
nothing: one `LayoutResult` at four resolutions is the same text geometry at four scales. 96 dpi is
there because the social presets are authored on the CSS pixel grid (1 px = 0.75 pt), so an
810 × 810 pt page exports at exactly 1080 × 1080 px (#460). Pixel
dimensions come from the MediaBox (`round(w · dpi / 72)`), and the encoder is deterministic — the
same PDF and options produce byte-identical files.

It is exported as two subpaths and never from the barrel `packages/pdf/src/index.ts`: `@opub/pdf/raster`
(the native backend) and `@opub/pdf/raster-browser` (the editor's browser renderer, same options).
That split is deliberate: `@napi-rs/canvas` is imported lazily inside the native call, and keeping it
off the barrel keeps the native dependency out of the bundle `apps/web` builds, while the browser
module stays importable from the editor and the tests. A missing backend throws
`NoCanvasError` at call time rather than returning empty pages. `apps/web/src/export/raster.ts` builds
and runs an image export through the browser module, and `apps/web/src/export/imageOptions.ts` models
the dialog's PDF | PNG | JPEG and 72/96/150/300 dpi choice. `apps/web/src/export/presets.ts` holds the
five named presets (`home`, `print-shop`, `booklet`, `cards`, `web-image`) as plain combinations of
that same form state, with no second export path. `ExportDialog` renders the preset selector, an
output select (PDF/PNG/JPEG), a resolution select (72/96/150/300 dpi) and, for PDF output, an
image-quality select (`print`, up to 300 dpi, or `compact`, 150 dpi, which re-encodes only opaque
rasters placed smaller than the cap), then runs the plan through `runPlannedExport`, so the path is
reachable from the UI (#166, #221).

**Where a change belongs.** Find the row that matches the question you are answering, not the file you
happen to have open:

| Kind of change | First file to open | Evidence it needs |
| --- | --- | --- |
| New document field or object type | `packages/core/src/schema.ts` | Schema test + an invariant case in `invariants.ts` |
| New mutation / editing operation | `packages/core/src/commands.ts` | `apply` → `undo` identity test, like the existing command tests |
| Mail-merge binding or expansion | `packages/core/src/mailmerge.ts` | `packages/core/test/mailmerge.test.ts`; keep `expandDocument` pure and its ids deterministic |
| Raster output (dpi, format, pixels) | `packages/pdf/src/raster.ts` | `packages/pdf/test/raster.test.ts` — pixel dimensions, byte-identical reruns, and the `@opub/pdf/raster` subpath |
| Text style, cascade or named styles | `packages/core/src/styles.ts` | A style test that pins the resolution order |
| Measurement, wrapping, chains, wrap-around | `packages/layout/src/` | A layout test; update `docs/LAYOUT_CONTRACT.md` if the output shape moves |
| What a PDF page looks like | `packages/pdf/src/render.ts`, `marks.ts`, `impose.ts` | Structural test + raster parity |
| Font substitution, a bundled face or a font embedded in a document | `packages/templates/src/fontRegistry.ts`, `fonts.ts` | Manifest hash (`pnpm fonts:verify`); an embedded-face test for the `.opub` asset path |
| A starter template | `packages/templates/src/templates/` | Layout and PDF export of the built document |
| Editor interaction, key binding | `apps/web/src/` | Playwright E2E; update `docs/SHORTCUTS.md` in the same PR |
| `.opub` read/write or format version | `packages/core/src/opub.ts` | Round-trip test; `docs/DOCUMENT_SCHEMA.md` in the same PR |

Two habits make the pipeline easy to debug. Trace one value end to end before changing it — e.g. a
`fontSizePt` from `document.json` through `schema.ts`, `layoutDocument()`, `LayoutResult`, and
`exportToPdf()` — and read the test that already covers that hop. And when a fix seems to need a
change in two layers, the question is usually which layer owns the fact; the answer is almost always
the lower one.

---

## 4. Coordinate System & Units

- **Canonical internal unit:** Typographic **points (`pt`)**, where:
  - `1 in = 72 pt`
  - `1 mm = 72 / 25.4 ≈ 2.83464567 pt`
  - `1 cm = 28.3464567 pt`
- **Origin:** Top-left of each page is `(0, 0)`, `+x` right, `+y` down.
  - Note: PDF uses bottom-left origin; `@opub/pdf` handles the `y_pdf = pageHeightPt - y_doc` transform in one centralized helper so the rest of the codebase never mixes coordinate systems.
- **Display units:** Users can toggle rulers and inspectors between `in`, `mm`, `cm`, and `pt`; conversion happens only at the UI boundary.

---

## 5. Key Subsystem Designs

### 5.1 Command-Based State & Undo/Redo (`@opub/core`)
Every mutation goes through a typed `Command` (e.g., `MoveObjectsCommand`, `UpdateTextCommand`, `LinkFramesCommand`, `AddPageCommand`, `AssignMasterPage`) that produces an Immer `Patch[]` and `inversePatches[]`.
- Coalescing: Continuous drags/typing within a 300ms window merge into a single undo step.
- Serialization: Commands never store DOM refs or class instances—only plain JSON values.

### 5.2 Deterministic Text Layout & Linked Reflow (`@opub/layout`)
Input: `Document`, `FontRegistry` (loaded `fontkit` fonts).
Output: `DocumentLayoutResult` containing positioned lines, glyph runs, and overflow flags for every text frame.
Contract: [`LAYOUT_CONTRACT.md`](./LAYOUT_CONTRACT.md) — the exact `LayoutResult` fields, units, invariants and decoration geometry.

Algorithm:
1. Build **story chains** by following `textFrame.nextFrameId` pointers (detect and reject cycles).
2. For each frame in the chain, compute **exclusion rectangles** from higher-z-order objects on the same page that have `wrap.mode !== 'none'`.
3. For each vertical line slice inside the frame's content box (accounting for padding and multi-column gutters):
   - Subtract exclusion rectangles to obtain available horizontal segments `(xStart, xEnd)`.
   - Greedy word-wrapping (with hyphen/soft-break fallback for long words) using `font.layout(text)` advance widths.
   - Record positioned `LayoutLine` with `x, y, baselineY, runs[]`.
4. When vertical space in frame `i` is exhausted, carry the remaining paragraph/run cursor into frame `i + 1`.
5. If text remains after the last frame in the chain, set `frame.hasOverflow = true`.

### 5.3 Interactive Editing Without Drift (`apps/web`)
- Display mode renders `LayoutResult` as crisp SVG (`<svg>` with exact `viewBox` in `pt`), giving razor-sharp zoom at any magnification and simple hit-testing.
- **One layout per document.** `useDocumentLayout()` (`apps/web/src/hooks`) is the only path from the
  UI to `layoutDocument`: it memoises on `(document, registry)` identity and delegates to the one-slot
  cache in `apps/web/src/state/layoutCache.ts`, so a remount or a second reader reuses the result
  instead of re-running the engine. The bundled registry is loaded once at app start
  (`loadFontsOnce()` in `apps/web/src/hooks/useBundledFonts.ts`) and shared through `useSyncExternalStore`.
  Pan and zoom are view state beside the document, never inputs to layout, so dragging the canvas
  moves one CSS transform and re-renders no page.
- **Text editing is built** (#28). `TextEditingOverlay.tsx` captures input through a hidden
  `<textarea>` keyed off the selected frame (no `contentEditable`), and computes the caret
  `(x, y, height)` and selection rectangles from `LayoutResult` character offsets via
  `apps/web/src/editing/textEdit.ts`. The painted caret and selection therefore use the same
  geometry as the canvas, so they cannot drift from the exported PDF. [`SHORTCUTS.md`](./SHORTCUTS.md)
  documents the caret keys and marks each one implemented.
- **Tables paint and their cells edit** (#168, slices 1-3). `PageCanvas.tsx` paints a table's fills,
  borders and the cell text the engine placed (`LayoutResult.tables`), the canvas twin of the PDF
  table renderer. `apps/web/src/editing/tableCellEdit.ts` holds the pure cell hit-test/box model and
  `TableCellOverlay.tsx`, mounted by `TextEditingOverlay`, edits a cell through the same
  `TextEditSession` union a frame uses and emits `SetTableCellText` inside the engine's coalescing
  window, so undo collapses a typing burst to one step. Structure is editable too: grid size
  (row/column count), add and remove on the last row or column, row/column reordering, and cell
  merge/split are commands in `@opub/core` driven from
  `apps/web/src/components/TableInspector.tsx` (#179, #229); a pasted block or a `.csv`/`.tsv`
  import lands at the selected cell as one `executeBatch`, so the whole block is a single undo step
  (#490). Appearance is a command
  too: `SetTableAppearance` (#469) sets the cell padding, the grid-rule colour and width, and the
  header / alternating row fills as one undoable intent, `@opub/layout` clamps the padding to half a
  cell so text can never be pushed outside its box, and
  `packages/pdf/test/table-padding-parity.test.ts` pins canvas and PDF to the same insets.

### 5.4 PDF Export & Imposition (`@opub/pdf`)
1. Runs `layoutDocument(doc, fontRegistry)`. A mail merge is exported by expanding first — `expandDocument()` in `packages/core/src/mailmerge.ts` returns one bound `Document` per CSV record — and then exporting each; the exporter never binds fields itself.
2. Renders each logical page into an embedded `PDFPage` (or `PDFEmbeddedPage` XObject when imposing).
3. Supports three output modes:
   - **Standard:** 1 logical page per PDF page, optional bleed box + crop marks.
   - **Booklet (Saddle-Stitch):** Pads page count to multiple of 4, pairs sheets `[N, 1], [2, N-1], ...` onto 2-up landscape sheets ready for duplex printing.
   - **N-up Sheet:** Tiles small pages (e.g., 10-up business cards on Letter) with configurable rows, cols, gutters, and cut marks. It tiles the pages it is given, so a mail-merge label or badge sheet arrives already packed one CSV record per tile by `packSheets` rather than being tiled again here.

   A fourth mode is **not** a PDF output: `rasterisePdf()` in `packages/pdf/src/raster.ts` takes the bytes any of the three produces and encodes PNG or JPEG at 72/96/150/300 dpi (the `web-image` preset uses 96 dpi so a social preset exports at its advertised pixel size). The editor reaches the same contract through `@opub/pdf/raster-browser`, so the native canvas backend stays behind `@opub/pdf/raster` and never reaches the browser bundle (§3.1).

**Structure tagging.** `exportToPdf()` writes a basic tagged PDF by default (`packages/pdf/src/tags.ts`, #494): `/MarkInfo << /Marked true >>` on the catalog, and a `/StructTreeRoot` holding one `/Document` whose children are, in paint order, a `/P` per text block (`/H1`–`/H6` when the paragraph's resolved style is named `Heading N`, and `/L` with one `/LI` per paragraph for consecutive list paragraphs, both since #620), a `/Table` whose kids are `/TR` rows of cells with each cell's text in its own `TD`/`TH` marked-content sequence (#616) — since #639 a table's leading `headerRows` rows are `/TH` with `/Scope /Column` inside a `/THead`, and the remaining rows are `/TD` inside a `/TBody` — and a `/Figure` with `/Alt` per image that carries alt text; plus a `/ParentTree` and each page's `/StructParents`. Since #642 each painted shape is an `/Artifact` marked-content sequence with no structure element, and since #644 the print marks are too. The tree is derived from the marked content the painter produced, so it cannot disagree with the render and nothing re-measures. It is deliberately not PDF/UA or WCAG conformance — no `/Lbl` list labels (the bullet or number is painted inside the item's own marked content), no nested lists, a list split by a page break becomes one `/L` per page, no reading-order correction, no `/ActualText`, and no `/Scope` value other than `/Column`; `tagged: false` restores the untagged byte stream.

**Print-shop package.** `packPrintPackage()` (`packages/core/src/printPackage.ts`, #560) writes one deterministic ZIP — `manifest.json` with a sha256 per entry, `document.json`, `README.txt` and every declared asset under `assets/` — and refuses missing, undeclared or digest-mismatched asset bytes. The export dialog's `Package for print shop (.zip)` action (#565, `apps/web/src/export/printPackage.ts`) adds the print-ready PDF (bleed and crop marks on, produced by the same `runExport` path), the `.opub` source, the bundled fonts the layout actually used with their OFL notices, and `PRINT-INSTRUCTIONS.txt`. A blocking preflight finding refuses the package with the same gate that disables the PDF button.

### 5.5 Thin Desktop Shell (`apps/desktop`)

The desktop build is the same `apps/web` bundle inside a Tauri v2 window. It adds no UI, no layout and no document logic: Rust is **2 852 lines** (`apps/desktop/src-tauri/src/lib.rs` 2 846, `apps/desktop/src-tauri/src/main.rs` 6) and does four things — create the window, forward `.opub` paths, expose native dialogs, trigger print. The hardening of those four (navigation scope, dialog extensions, argv handling) is why the file grew from the ~400 lines that first shipped.

- **One integration point.** `apps/desktop/scripts/sync-web.mjs` builds `apps/web`, copies the output to the development repository's dist (Tauri's `frontendDist`) and appends exactly one tag before `</body>`:
  `<script type="module" src="/bridge.js"></script>`. `apps/desktop/frontend/bridge.js` (650 lines) is the only desktop JavaScript: it forwards open requests and invokes commands, and never parses, lays out or writes a document. `apps/web` is not edited.
- **Open path.** A `.opub` path from `argv` (Windows file association, Linux) or from `RunEvent::Opened` (macOS; the variant is Apple-only and compiles behind `cfg(any(target_os = "macos", target_os = "ios"))`) is queued and emitted as the Tauri event `opub://open-path`, so a cold start cannot drop it. `apps/web/src/io/desktop.ts` subscribes through `installDesktopOpenHandling` and opens the queued document (#142).
- **Dialogs and print.** `pick_document`, `pick_save_path` (`.opub`), `pick_pdf_save_path` (`.pdf`) and `print_window` are `async` commands that await the dialog callback rather than calling the blocking variants, so an open dialog never parks a runtime worker. `@opub/pdf` produces the PDF bytes in the web layer; the shell only returns the chosen path. The print trigger lives in `apps/web/src/print/printDocument.ts`: on desktop it calls `window.opubDesktop.print()` → `print_window`, which evaluates `window.print()` in the shell's own webview; in a browser it calls `window.print()` directly. Both routes paginate through the `@media print` block in `apps/web/src/styles.css` (#163).
- **Supported desktop target.** Windows 10/11 x64 only. macOS and Linux desktop bundles are not planned.

The shell's build, MSI, launch-smoke and association-table details — including which steps only a
Windows runner can do — are in [`apps/desktop/README.md`](../apps/desktop/README.md).

---

## 6. Automated Verification Strategy (Factory Gates)

Because visual layout bugs easily slip past unit tests, the repo enforces **three verification layers**:

1. **Unit & Property Tests (Vitest):**
   - Unit conversion round-trips, Zod schema validation, undo/redo symmetry (`apply` then `undo` equals initial state).
   - Linked frame overflow, text wrapping exclusion math, cycle detection, booklet imposition ordering (`imposeBooklet(8) === [[8,1],[2,7],[6,3],[4,5]]`).
2. **PDF Structural & Raster Parity Tests:**
   - Export golden fixture documents to PDF, verify PDF page count, dimensions, embedded fonts, and text presence.
   - Rasterize exported PDFs with `pdfjs-dist` + `@napi-rs/canvas` to PNG and assert ink against the layout tree (structural + raster parity), not against a golden image.
3. **Playwright E2E Visual Tests:**
   - Automated browser workflows: create document, add linked frames, type overflow text, drag image to trigger text wrap, undo/redo, export PDF, assert zero console errors and visual snapshot match.

### 6.1 Which lane is authoritative

The three layers above run on two lanes, and the split is deliberate rather than a duplicate run on
two operating systems. Both workflows live in the development repository's : `ci.yml` on the Linux runners
(`the Linux runner`, `the Linux runner`) and `windows-ci.yml` on the Windows runners (`the Windows runner`,
`the Windows runner`), and all four are containers or VMs on **one physical host**.

- **Linux is the full-suite authority.** `Typecheck, lint, unit tests` runs the whole workspace
  vitest suite on every pull request — every package, both calibrated perf guards, the web build —
  and `Playwright visual smoke` runs the complete Playwright spec set. "The suite passes" means it
  passed there. A new test needs no Windows edit to be covered: it joins the full run by existing.
- **Windows verifies what only Windows can.** The Windows lane carries the native desktop build
  (`cargo check`, `cargo test`, the release binary), the WiX MSI and its `.opub` association, the
  MSI install/launch/uninstall check (`install-verify`), the launch and association smoke tests, and
  the tests whose subject *is* the Windows environment: timezone-sensitive `.opub` determinism,
  path-separator and line-ending handling, and the PowerShell step contracts.
- **Windows runs the same unit selection as Linux; the PR path gate narrows the lane, not a smaller
  suite.** The Windows `Unit tests` step runs the identical `pnpm exec vitest run --maxWorkers=4`
  selection as Linux (same `node_modules`/`dist` excludes, same three perf excludes), and the same
  three calibrated perf guards follow it in their own isolated `--no-file-parallelism` steps. That
  is deliberate: Windows proves timezone, path, line-ending and PowerShell behaviour against the
  real suite, not a hand-picked sample, so there is no Windows-only test list to keep in sync.
  What keeps the scarce lane free is the Windows path filter (`Windows path filter` /
  `changes`): a PR whose diff touches no Windows-relevant path skips the job's steps and still
  reports the required context in seconds, while a push to main and every version tag run the full
  gate. the development repository's ci-contract test ("Windows unit step matches the Linux selection") pins the two
  unit commands as identical and the three isolated perf-guard steps after the Windows unit step,
  so a hand-edited Windows filter or a dropped `--maxWorkers=4` fails there.
- **The Windows lane is serialised per ref, not host-wide.** Its `concurrency` group is
  `windows-ci-${{ github.ref }}`: two runs of one branch never stack, while two different branches
  can still overlap on the two `the Windows runner*` runners, and that overlap is what the Windows path
  filter and the fast-fail ordering exist to keep rare. The format/typecheck/font gates run before
  anything long so a formatting slip fails in about a minute on the scarce runner instead of ten.
  The consequence is a queue, not a failure: a Windows check can sit `queued` behind another job's
  lane. Read the queue before reading a red — see `GUARDS.md` row 54 for the
  measurements that set this policy and `CONTEXT.md` for what a contributor should
  expect.