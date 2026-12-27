# Document Schema & `.opub` File Format

## 1. `.opub` Container Format

An `.opub` file is a standard ZIP archive with the following layout:

```text
my-newsletter.opub (ZIP)
├── manifest.json        # Format version, app version, created/modified timestamps
├── document.json        # Canonical Document JSON validated against DocumentSchema
├── preview.png          # Optional 400px-wide thumbnail of page 1 (a declared asset, see below)
└── assets/
    ├── <assetId>.png    # Embedded images (PNG, JPEG, WebP, SVG)
    └── fonts/           # Optional embedded custom TTF/OTF fonts
```

All internal references to images/fonts use `assetId` keys into `document.assets`, never absolute filesystem paths.

`preview.png` is not a free-floating extra: the thumbnail is declared in `document.assets` with
`role: "preview"` and mime type `image/png`, so its bytes are covered by the same `sha256` check
every other stored asset gets on read (#472). At most one preview asset may exist
(`duplicate-preview-asset`), it must be `image/png` (`preview-asset-mime`), and the editor strips it
when it opens the archive so the document a user edits never carries derived data; save and
emergency backup re-declare it. An archive whose `preview.png` carries no declaration (a legacy
file) still opens: the entry is returned as a bare thumbnail with no digest to check it against,
which is exactly the gap the declaration closes for new saves.

---

## 2. Canonical TypeScript Model (`@opub/core`)

All spatial measurements (`x`, `y`, `width`, `height`, `fontSize`, `margin`, `bleed`, `strokeWidth`) are in **points (`pt`)** where `1 in = 72 pt`.

```ts
export type ID = string; // nanoid / UUIDv4

export type DisplayUnit = 'in' | 'mm' | 'cm' | 'pt';

export interface Document {
  schemaVersion: 1;
  id: ID;
  title: string;
  displayUnit: DisplayUnit;
  pageSetup: PageSetup;
  styles: {
    paragraph: Record<ID, ParagraphStyle>;
    character: Record<ID, CharacterStyle>;
  };
  stories: Record<ID, Story>;           // Text content shared across linked TextFrames
  masterPages: Record<ID, MasterPage>;
  pages: Page[];
  assets: Record<ID, AssetEntry>;
  mailMerge?: MailMergeConfig;
}

export interface PageSetup {
  widthPt: number;                      // e.g. 612 for US Letter (8.5 in)
  heightPt: number;                     // e.g. 792 for US Letter (11 in)
  facingPages: boolean;
  margins: {
    top: number;
    bottom: number;
    inside: number;                     // left on single-page / right-hand page
    outside: number;                    // right on single-page / right-hand page
  };
  bleedPt: number;                      // 0 or typically 9 pt (0.125 in)
  columns: {
    count: number;
    gutterPt: number;
  };
}

export interface MasterPage {
  id: ID;
  name: string;
  objects: PageObject[];
  watermark?: boolean;                  // paint behind page content (rendering owned by web/pdf)
}

export interface Page {
  id: ID;
  masterPageId?: ID | null;
  objects: PageObject[];                // Ordered bottom-to-top (z-order)
  guides: Guide[];
}

export interface Guide {
  id: ID;
  axis: 'x' | 'y';
  positionPt: number;
}
```

### 2.1 Page Objects

```ts
export interface BaseObject {
  id: ID;
  type: 'text' | 'image' | 'shape' | 'table' | 'group';
  name?: string;
  x: number;                            // pt, relative to page top-left (may be negative on pasteboard)
  y: number;
  width: number;
  height: number;
  rotationDeg: number;                  // 0..360 around center
  opacity: number;                      // 0..1
  locked: boolean;
  visible: boolean;
  wrap: {
    mode: 'none' | 'bounding-box' | 'top-and-bottom';
    marginPt: number;                   // default 6 pt
  };
  link?: Link;                          // Clickable target exported as a PDF /Link annotation
}

export interface TextFrameObject extends BaseObject {
  type: 'text';
  storyId: ID;                          // Points into document.stories
  prevFrameId?: ID | null;              // Doubly-linked chain for multi-frame flow
  nextFrameId?: ID | null;
  paddingPt: { top: number; right: number; bottom: number; left: number };
  columns: number;                      // >= 1
  columnGutterPt: number;
  verticalAlign: 'top' | 'middle' | 'bottom';
  fillColor?: string | null;            // Hex #RRGGBB or #RRGGBBAA
  strokeColor?: string | null;
  strokeWidthPt: number;
}

export interface ImageFrameObject extends BaseObject {
  type: 'image';
  assetId: ID;
  fit: 'contain' | 'cover' | 'stretch';
  cropOffsetX: number;                  // normalized -1..1
  cropOffsetY: number;
  scale: number;                        // >= 1 for cover zoom
  cornerRadiusPt: number;
  strokeColor?: string | null;
  strokeWidthPt: number;
}

export interface ShapeObject extends BaseObject {
  type: 'shape';
  shapeKind: 'rect' | 'ellipse' | 'line' | 'arrow' | 'polygon';
  cornerRadiusPt?: number;
  polygonSides?: number;
  fillColor?: string | null;
  strokeColor?: string | null;
  strokeWidthPt: number;
  strokeDash?: number[];
}

export interface TableObject extends BaseObject {
  type: 'table';
  rows: number;
  cols: number;
  colWidthsPt: number[];
  rowHeightsPt: number[];
  cells: TableCell[][];
  borderColor: string;
  borderWidthPt: number;
  headerRowFill?: string | null;
  alternatingRowFill?: string | null;
  headerRows: number;                   // Leading rows tagged /TH inside /THead; 0 by default (#637)
}

export interface TableCell {
  text: string;
  style: CharacterStyleOverride;
  align: 'left' | 'center' | 'right';
  fillColor?: string | null;
  span?: TableCellSpan;                 // Present only on the anchor of a merged block (#168)
}

/** A merged block's extent, stored on its top-left (anchor) cell; absent on every other cell. */
export interface TableCellSpan {
  rows: number;                         // Covered rows including the anchor, 1..MAX_TABLE_DIMENSION
  cols: number;                         // Covered columns including the anchor, 1..MAX_TABLE_DIMENSION
  anchorText?: string;                  // The anchor's own pre-merge text, restored by SplitTableCell
}

A merged block is stored only on its top-left anchor: the anchor's `text` holds the folded visible
text of the whole block (the covered cells' text joined in reading order), and `span.anchorText`
keeps the anchor's own pre-merge text so a split can restore it. The covered cells are never
rewritten — they keep their own `text` and are simply not painted while the anchor spans them,
which is what makes merge-then-split lossless.

`headerRows` (#637) is the number of leading table rows that are header rows, used by accessible
PDF tagging: those rows emit `/TH` cells with `/Scope /Column` inside `/THead`, and the remaining
rows emit `/TD` inside `/TBody`; `0` keeps the historical `/Table` → `/TR` → `/TD` shape. It
defaults to `0`, so documents written before the field existed parse and serialise unchanged. The
schema checks that it is a non-negative integer; the relational rule `0 <= headerRows <= rows` is
enforced by `validateDocument` as `bad-table-header-rows`.

export interface GroupObject extends BaseObject {
  type: 'group';
  children: PageObject[];               // Coordinates relative to group's (x, y)
}

export type PageObject =
  | TextFrameObject
  | ImageFrameObject
  | ShapeObject
  | TableObject
  | GroupObject;
```

### 2.2 Stories & Rich Text

Separating `Story` from `TextFrameObject` is the standard DTP pattern (used by InDesign and Scribus). Multiple linked `TextFrameObject`s reference the **same `storyId`**, so editing text in any frame mutates one canonical story without duplicating or splitting content across frames.

```ts
export interface Story {
  id: ID;
  paragraphs: Paragraph[];
}

export interface Paragraph {
  id: ID;
  styleId?: ID;
  align?: 'left' | 'center' | 'right' | 'justify';
  lineHeight?: number;                  // multiplier, e.g. 1.25
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  firstLineIndentPt?: number;
  listType?: 'none' | 'bullet' | 'numbered';
  runs: TextRun[];
}

export interface TextRun {
  text: string;                         // May contain {{pageNumber}}, {{pageCount}}, or {{MergeField}}
  styleId?: ID;
  fontFamily?: string;
  fontSizePt?: number;
  fontWeight?: 400 | 700;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;                       // #RRGGBB
  link?: Link;                          // Per-run hyperlink; exported over the run's own bounds
}
```

A link is a URL (external) or a page (an internal jump within the exported PDF):

```ts
export type Link =
  | { kind: 'url'; href: string }       // scheme allowlist: https:, http:, mailto:
  | { kind: 'page'; pageId: ID };        // must name an existing page
```

Only those three schemes are accepted; `javascript:`, `data:` and `file:` are rejected at validation
time, and an `href` may not contain whitespace or control characters (a viewer would strip them
before resolving the URI, which is how a disguised scheme slips past a prefix check).

### 2.3 Assets & Mail Merge

```ts
export interface AssetEntry {
  id: ID;
  filename: string;
  mimeType:
    | 'image/png'
    | 'image/jpeg'
    | 'image/webp'
    | 'image/svg+xml'
    | 'application/pdf'
    | 'font/ttf'
    | 'font/otf';
  widthPx?: number;
  heightPx?: number;
  /** Page count of an `application/pdf` asset, so page indices can be range-checked. */
  pdfPageCount?: number;
  sha256: string;
}

export interface MailMergeConfig {
  headers: string[];
  rows: Record<string, string>[];
  activePreviewRowIndex: number | null;
}
```

An `application/pdf` asset is placed artwork: `ImageFrameObject.pdfPageIndex` (zero-based, absent means
page 1, read through `pdfPageIndexOf`) selects which page the frame shows, and `AssetEntry.pdfPageCount`
lets `validateDocument` reject an out-of-range page without reading the bytes. A placed PDF is capped at
`MAX_PDF_ASSET_BYTES` (25 MiB) and must start with the `%PDF-` signature on both write and read; the
exporter embeds the page as a Form XObject rather than rasterising it, so it stays vector.

---

## 3. Document Invariants (Enforced by Validator & Tests)

1. **No linked-frame cycles:** Following `nextFrameId` from any `TextFrameObject` must terminate without revisiting a frame.
2. **Symmetric doubly-linked pointers:** If `A.nextFrameId === B.id`, then `B.prevFrameId === A.id` and `A.storyId === B.storyId`.
3. **Referential integrity:** Every `storyId`, `assetId`, and `masterPageId` referenced on a page must exist in the document's respective map.
4. **Link targets resolve:** A `{ kind: 'page' }` link's `pageId` must exist, and a `{ kind: 'url' }` link's scheme must be one of `https:`, `http:`, `mailto:`.
5. **Finite positive dimensions:** Page width/height `> 0`, object width/height `>= 1 pt` (except lines where one axis may be `0`), opacity in `[0, 1]`.
6. **Strict Zod validation:** Loading any `.opub` file validates `document.json` via `DocumentSchema.parse(...)` and rejects corrupted or unknown schema versions with actionable error messages.