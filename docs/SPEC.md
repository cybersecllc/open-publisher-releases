# Product Specification — Open Publisher (v1.0 / v1.1)

## 1. Problem & Goal

Microsoft Publisher reached end of life in October 2026, leaving schools, nonprofits, churches, community groups, and small businesses without an approachable, print-accurate desktop publishing tool. Existing open-source tools either lack freeform page layout (LibreOffice Writer) or have steep professional prepress learning curves (Scribus).

**Goal:** Deliver a fast, intuitive, open-source desktop publisher that lets a non-designer or everyday marketer create print-ready flyers, brochures, newsletters, postcards, booklets, and matching digital campaign graphics in minutes, with reliable PDF/image output and zero cloud lock-in.

---

## 2. Target Users & Core Workflows

1. **Newsletter Editor:** Multi-page document with master page headers/footers, multi-column linked text frames that auto-flow across pages, images with text wrap, exported as a folded **booklet PDF**.
2. **Small Business / Marketing Coordinator:** Picks a **tri-fold brochure**, **event flyer**, or **social promo** template, applies their **Brand Kit** colors/logo in one click, drops in photos and an offline **QR code**, snaps and aligns elements effortlessly, and exports both a **print-ready PDF** (with bleed/crop marks and plain-English preflight) and matching **PNG/JPEG social graphics**.
3. **Office / Community Coordinator:** Designs a postcard, certificate, event name badge sheet, or address label sheet, imports a **CSV file**, clicks columns to bind fields (`{{FirstName}}`, `{{Address}}`), previews records, and exports a merged multi-page PDF.

---

## 3. v1.x Scope (Must Have)

### 3.1 Document & Page Management
- **Page presets (print & digital):** US Letter, US Legal, Tabloid, A4, A5, A3, Business Card (3.5×2 in), Postcard (6×4 in), Social Post (1080×1080 px), Story/Vertical Flyer (1080×1920 px), Email Header (600×200 px), LinkedIn/Event Banner, and custom dimensions (`in`, `mm`, `cm`, `pt`).
- **Orientation & facing pages:** Portrait / landscape; single-page or facing-page (spread) view for newsletters and booklets, with automatic viewport fit and active-page ruler alignment on document load.
- **Margins, bleed, and column guides:** Configurable per-document margins, optional bleed (e.g., 0.125 in / 3 mm), non-printing column/row layout guides, and non-printing fold/panel labels on folded templates (e.g., *Front Cover*, *Back Panel*, *Inside Flap*).
- **Page operations:** Add, duplicate, reorder (drag-and-drop thumbnail strip with live miniature page previews), delete pages.
- **Master pages:** Reusable background templates (headers, footers, page numbers via `{{pageNumber}}` / `{{pageCount}}`, watermarks) creatable, editable, deletable, and assignable per page.

### 3.2 Canvas & Object Manipulation
- **Object types:**
  - **Text Frame** (rich styled text, multi-column option, padding, vertical alignment, border/fill, soft drop shadow)
  - **Image Frame** (PNG, JPEG, WebP, SVG; drag-and-drop placement onto canvas, fit/fill/crop/scale controls, shape masks such as circle/rounded, border, corner radius, soft drop shadow). Imports are capped at 25 MiB, accepted only when the bytes match their declared type (PNG/JPEG/WebP signatures, SVG root), and SVGs must pass the same sanitizer as PDF export — at upload and again before any `blob:` URL is created.
  - **Vector Shapes** (rectangle, rounded rectangle, ellipse, line, arrow, polygon/star; fill, stroke, dash, opacity, soft drop shadow)
  - **QR Code & Vector Icons** (offline vector SVG QR code generator for URLs/contact/text and built-in offline vector icon library, rendered cleanly on canvas and PDF)
  - **Group** (nested grouping/ungrouping with proportional scaling)
  - **Table (basic)** (rows/cols, cell padding, borders, alternating row shading, direct on-canvas cell editing)
- **Direct manipulation:**
  - Smooth pan & zoom (10%–800%, fit page, fit width, 100% physical size; `Space+Drag` and middle-drag pan).
  - Multi-select (shift-click, marquee drag), move, resize (8 handles, aspect-lock with Shift), rotate, and right-click context menu for common object actions.
  - **Alignment & distribution:** One-click Align (left/center/right, top/middle/bottom), Distribute (horizontally/vertically), and Center on Page for selected objects.
  - **Smart snapping & guides:** Snap to margins, page center, grid, and other objects' edges/centers with visual distance indicators. Guide classes pair with specific parts of the moving object: page centre and object centres pair with the object's **centre**; margins and object edges pair with the object's **edges**. When two candidates tie on distance, an edge match beats a centre match; then guides rank page centre > margin > sibling edge > sibling centre > ruler-guide > grid; then the lower position wins. (Decided 2026-12-21 so canvas guide rendering and the layout helper cannot disagree; #46 added ruler guides and grid lines as edge-only guides, ranked after the four original classes.)
  - **Z-order & locking:** Bring forward/to front, send backward/to back, lock/unlock, show/hide via Layers panel with human-friendly object labels.
  - **Scratch area (pasteboard):** Space outside the page boundary to park unused images/text boxes (classic Publisher feature).
- **Undo / Redo:** Unlimited atomic history stack across all document mutations, exposed via both keyboard shortcuts and toolbar controls.

### 3.3 Text & Linked Text Frames (Killer Feature)
- **Rich text formatting:** Font family (bundled SIL OFL sans, serif, display, condensed, editorial, monospace, and script faces), size (`pt`), weight, italic, underline, strikethrough, color, alignment (left, center, right, justify), line height, paragraph spacing (before/after), first-line indent, bulleted and numbered lists — all directly editable in the UI with live color/decoration fidelity during inline editing.
- **Linked text frame chains:**
  - Any text frame can link its overflow to another text frame on the same page or any other page.
  - Visual overflow indicator (`+` badge in red) when text exceeds the last frame in a chain, clickable on canvas to link to a target frame.
  - Visual chain indicators (optional overlay showing flow arrows between linked frames).
  - Editing, typing, or resizing any frame in the chain immediately reflows downstream frames.
- **Text wrapping around objects:**
  - Any image or shape can specify wrap mode: `none`, `bounding-box`, `top-and-bottom`, with configurable wrap margin (`pt`), directly configurable in the Inspector.
  - Text frames behind/overlapping wrapped objects automatically flow around the exclusion zone.
- **Paragraph & Character Styles:** Named reusable styles (e.g., Heading 1, Body, Caption) with full property editing so updating a style updates all linked text across the document.

### 3.4 Templates, Brand Kit & Asset Library
- **Built-in starter templates (v1 ships at least 8; v1.1 adds marketing & mail-merge packs):**
  1. Blank US Letter / A4
  2. Tri-Fold Brochure (2-sided, 3-panel fold guides and non-printing panel labels)
  3. 4-Page Newsletter (facing pages, linked text frames, master page numbers)
  4. Event Flyer
  5. Business Card Sheet (10-up Avery-style grid)
  6. Greeting Card (half-fold / quarter-fold)
  7. Certificate of Achievement
  8. Postcard (front & back)
  9. Marketing & Events additions: Social Promo Square, Event Name Badges (6-up, mail-merge ready), Address Labels (30-up, mail-merge ready)
- **Brand Kit & Color Palettes (local-first):** Saved organization color swatches pinned in color pickers, preferred heading/body fonts, reusable logo/snippet library (building blocks), and one-click Color Palette swap across a document.
- **Save as template:** Users can save any document as a reusable, portable `.opub-template` file (export/import across machines as well as local storage).

### 3.5 Mail Merge (CSV Data Merge)
- Upload/select a `.csv` file (with a built-in downloadable sample CSV for quick onboarding).
- Click any imported CSV column or existing merge field (e.g., `{{Name}}`, `{{Company}}`) to insert it into the selected text frame.
- Toggle **Preview Mode** with record stepper (`Record 1 of N`).
- Export all merged records into a single combined PDF (or individual PDFs in a ZIP).

### 3.6 Print, Preflight & PDF/Image Export
- **Task-oriented export presets:** Plain-English export choices (*Print at home*, *Print shop with bleed & crop marks*, *Folded booklet*, *Multiple per sheet*, *Social / web image*) backed by native OS save dialogs on desktop.
- **Standard PDF export:** Vector text with embedded font subsets, crisp vector shapes, high-DPI embedded images, exact page dimensions.
- **Print marks:** Optional crop marks, bleed area, and registration marks.
- **Preflight ("Check before printing"):** Pre-export panel listing text overflow, missing image assets, low-resolution images (`< 150 DPI` at placed size), and objects outside page/bleed bounds, with click-to-select navigation.
- **Booklet imposition:** Automatic saddle-stitch page reordering (e.g., for an 8-page A5 booklet printed 2-up double-sided on A4/Letter: `[8,1], [2,7], [6,3], [4,5]`), auto-padding to multiples of 4.
- **N-up / tiled sheet export:** Print multiple copies of small layouts (business cards, postcards) onto a single Letter/A4 sheet.
- **PNG / JPEG export:** Export individual pages at configurable DPI (72, 150, 300 DPI) directly from the Export dialog.

### 3.7 File Format & Persistence
- Native open format: `.opub` (standard ZIP archive containing `document.json`, embedded `assets/`, and `preview.png`).
- `.opub` files arrive from other people, so the reader is a guard as well as a parser: the ZIP central directory is read before anything is inflated, and an archive is refused when it declares more than 10 000 entries, more than 250 MiB for a single entry, or more than 1 GiB uncompressed in total, or when its data inflates past its declared size. `manifest.json` and `document.json` carry their own, much tighter ceilings — 1 MiB and 32 MiB — enforced before the bytes are UTF-8 decoded or handed to `JSON.parse`, so a JSON bomb cannot OOM the reader. Every entry is inflated exactly once. `@opub/core` exports the limits as `MAX_ENTRIES`, `MAX_ASSET_UNCOMPRESSED_BYTES`, `MAX_TOTAL_UNCOMPRESSED_BYTES`, `MAX_MANIFEST_UNCOMPRESSED_BYTES` and `MAX_DOCUMENT_UNCOMPRESSED_BYTES`, each with a stable `OpubError` code.
- Entry names that escape the container (`..` segments, absolute paths, backslashes, drive letters, Windows device names, NUL bytes) are rejected on every host, not just on Windows.
- Save in-place (`Ctrl/Cmd+S`) vs explicit `Save As…`, unsaved-changes dirty indicator with confirmation before discarding edits, and autosave to IndexedDB (web) / local app data (desktop) with crash recovery.

---

## 4. Explicit Non-Goals for v1.0 (Deferred to v2+)

Keeping these out of v1 prevents architectural bloat and maximizes delivery reliability:

- **Legacy `.pub` binary import:** Complex proprietary format; deferred to v2 (via optional `libmspub` WASM/native bridge).
- **CMYK / ICC color profile separation & PDF/X-4:** v1 targets sRGB with clean print-ready PDF 1.7 output (sufficient for home/office printers and modern digital print shops).
- **Real-time multiplayer collaboration:** Single-user local-first app in v1.
- **Irregular/alpha-channel contour text wrapping:** v1 supports `none`, `bounding-box`, and `top-and-bottom` wrap; alpha-mask polygon wrap is v2.
- **Complex OpenType shaping / RTL / vertical CJK scripts:** v1 focuses on Latin/LTR typography via HarfBuzz/fontkit metrics, with RTL/CJK as a structured v2 extension.
- **macOS and Linux desktop installers:** Open Publisher targets Windows 10/11 (64-bit) only.

---

## 5. UX & Usability Requirements

- **Familiar, uncluttered layout:** Compact top toolbar (File, Templates, Insert, Undo/Redo, contextual formatting, Mail Merge, Export), left Pages/Layers/Masters rail with live thumbnails, center pasteboard canvas with rulers (`in` / `mm` / `pt`), right collapsible contextual Properties Inspector, and bottom status bar housing compact zoom controls — with a Light / Dark workspace theme toggle and plain-English labels (no internal IDs or debug telemetry in visible chrome).
- **Keyboard shortcuts:** Standard desktop conventions (`Ctrl/Cmd+Z/Y`, `Ctrl/Cmd+C/V/D`, `Ctrl/Cmd+G`, `Delete`, arrow-key nudge `1 pt` / `Shift+Arrow` `10 pt`, `Space+Drag` pan, `Ctrl+Scroll` zoom), plus an in-app shortcut cheat sheet.
- **Light / Dark workspace theme:** A status-bar toggle switches the editor chrome and pasteboard between the default dark theme and a neutral light one, persisted across reloads (`localStorage`). Document paper stays white in both themes so print layouts are not judged through dark-mode contrast illusions; theme tokens and contrast floors are in `docs/ACCESSIBILITY.md` §6.
- **Zero-latency feel:** Dragging, resizing, and typing in a 16-page newsletter must stay ≥ 60 FPS on a standard laptop.

---

## 6. Post-v1.1 Roadmap Extensions (v1.2 – v2.0)

Extensions planned after v1.0/v1.1 parity (`M7`) that preserve the single-layout-engine, local-first, approachable-DTP design while closing the highest-value real-world Microsoft Publisher workflows. Each item is tracked as vertical factory slices in [`docs/MILESTONES.md`](MILESTONES.md).

### 6.1 Everyday Authoring Power-Ups (v1.2 — M8)
- **Custom local font import:** Import `.ttf`/`.otf` faces through the UI, validate with `fontkit`, embed in `.opub` (`document.assets`), and register in `FontRegistry` so canvas and PDF render identically.
- **Recent documents:** Persist recently opened/saved `.opub` paths (within the desktop shell's `AuthorizedPaths` boundary) in **File → Open Recent** and the startup Template Picker.
- **Clean Preview Mode:** One toggle / `W` shortcut that hides margins, guides, grid, frame borders, fold labels, and flow arrows while clipping pages to trim bounds.
- **Find & Replace:** Document-wide search and atomic undoable replace (`Ctrl/Cmd+F`, `Ctrl/Cmd+H`) across all stories and pages, preserving character formatting.
- **Tracking & text case:** Non-destructive `letterSpacingPt` and `textTransform` (`uppercase`, `lowercase`, `capitalize`) computed in `@opub/layout` and painted identically on canvas and in PDF.
- **Object productivity:** Horizontal/vertical flip for shapes and images, color eyedropper, and one-click Format Painter.

### 6.2 Digital, Print & Content Import Workflows (v1.3 — M9)
- **Interactive PDF hyperlinks:** External (`https:`, `http:`, `mailto:`) and internal page links on objects and text runs, exported as standard PDF `/Link` annotations.
- **Email-optimized PDF compression:** Optional export-time image downsampling/JPEG re-encoding (`150 DPI` compact vs. `300 DPI` print) that leaves source `.opub` assets untouched.
- **Word (`.docx`) and Markdown article import:** Pure, browser-safe import directly into text frames (preserving headings, bold/italic/underline, and lists) with automatic linked-frame reflow.
- **Dynamic calendar & spreadsheet table paste:** Month/Year/week-start calendar generator in Page Parts and TSV/CSV paste or import directly into tables.
- **Offline spell check:** Non-blocking, offline dictionary scan over document stories with click-to-jump and single-undo replacement.
- **PDF asset placement:** Place an external `.pdf` page as vector artwork inside `.opub`, previewed via `pdfjs-dist` and embedded losslessly via `pdf-lib`'s `embedPdf`.

### 6.3 Accessibility, Migration & Print Packaging (v2.0 — M10)
- **Accessible / Tagged PDF export:** Document metadata (`author`, `subject`, `language`), image `altText`, and PDF structure tree tags (`Document`, `P`, `Figure` with `/Alt`, `Table`) following layout reading order.
- **Pack-and-Go Print Package:** One-click `.zip` export bundling print-ready PDF (with bleed/crop marks), `.opub` source, embedded fonts + OFL licenses, and `PRINT-INSTRUCTIONS.txt`.
- **Best-effort legacy `.pub` importer:** Sandboxed `.pub` → `.opub` conversion extracting pages, text frames, basic formatting, and images into a schema-valid document with a structured import-warnings report.
