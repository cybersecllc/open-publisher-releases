# Layout Contract — `LayoutResult`

The output of `layoutDocument(doc, registry)` from `@opub/layout` (`packages/layout/src/layout.ts`).
It is the single source of text geometry for both consumers: the SVG canvas in `apps/web` and the
PDF exporter in `@opub/pdf` stroke and place glyphs from these numbers and never re-measure or
re-wrap text themselves.

This document describes **what the current implementation produces**, not a target design. If the
code and this file disagree, that is a bug in one of them; `packages/layout/test/contract.test.ts`
fails when a field marked required below disappears from a produced result.

## 1. Shape

```text
LayoutResult
├── frames: FrameLayout[]          one entry per text frame, in document order
│   ├── frameId, pageIndex
│   ├── hasOverflow
│   └── lines: LayoutLine[]        placed lines, reading order
│       ├── x, baselineY, widthPt
│       ├── runs: LayoutRun[]      glyph runs, visual order
│       │   └── text, x, widthPt, fontSizePt, resolvedFace
│       └── decorations: DecorationSegment[]
│           └── kind, xStartPt, xEndPt, yPt, thicknessPt
└── tables: TableLayout[]          one entry per table, in document order
    └── tableId, pageIndex, cells: TableCellLayout[]
        └── row, column, runs, widthPt, baselineY
```

There is **no page level in the result**: a frame records the index of the page it sits on
(`pageIndex`, 0-based into `doc.pages`), and `frames` is ordered page by page and then by the order
of objects inside `page.objects`. A page with no text frames contributes no entry, so `frames`
index is not a page index.

`warnings` sits next to `frames` and `tables` on the root and is a `LayoutWarning[]` — a union of
`font-substituted` (a requested face was resolved through the fallback table), `font-invalid` (an
embedded font asset could not be used) and `unknown-merge-field` (a `{{Field}}` absent from the active
record). Every warning carries `code` and `message`; `frameId`/`field` appear only where they apply.
Order is fixed so the determinism guard holds: font-invalid by asset id, then one font-substituted per
requested face in first-encounter order, then merge fields by page, frame id and field name.

### Required fields

Every field listed here is present on every produced object of that type. A test reads this block
and asserts the fields exist on a real `LayoutResult`, so removing one from the code without
removing it here (or the reverse) fails the suite.

<!-- required-fields
LayoutResult: frames, tables, warnings
FrameLayout: frameId, pageIndex, lines, hasOverflow, endCursor
LayoutLine: x, baselineY, widthPt, runs, decorations, paragraphIndex
LayoutRun: text, x, widthPt, fontSizePt, resolvedFace, style
LayoutWarning: code, message
DecorationSegment: kind, xStartPt, xEndPt, yPt, thicknessPt, color
-->

`LayoutWarning.frameId` is optional: a warning may be document-scoped, and the field is omitted
rather than set to `undefined` when it does not apply. All other fields are always present.

## 2. Units and coordinate system

- **Points.** Every length in the result is in typographic points, `1 in = 72 pt`, matching the
  document model. No other unit appears anywhere in the tree.
- **Top-left origin, +y down.** `x` grows to the right, `y` grows downward from the top-left corner
  of the page. This is the document model's convention; the PDF exporter is the one place that
  flips to PDF's bottom-left origin, and it flips *from* these numbers.
- **Absolute coordinates.** `LayoutLine.x`, `LayoutLine.baselineY`, `LayoutRun.x`, and the
  decoration `xStartPt`/`xEndPt`/`yPt` are all page coordinates. Nothing in the tree is
  frame-relative; a renderer needs no transform to place a line.
- **Baseline, not box.** `baselineY` is the y of the baseline. The top of the line box is
  `baselineY − ascent` and its bottom is `baselineY + |descent|`, where ascent/descent come from the
  face's `hhea` table unless the face sets `OS/2.fsSelection.useTypoMetrics`, in which case the
  `OS/2` typo metrics are used (see `verticalMetrics` in `measure.ts`).
- **Six decimals.** Every number the engine computes is rounded to 6 decimal places before it leaves
  the module, so the same document serialises byte-for-byte identically in any process.

## 3. Frames

`FrameLayout` describes one text frame's placed content.

| field         | meaning                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `frameId`     | `id` of the `TextFrameObject` this layout belongs to.                                                                 |
| `pageIndex`   | 0-based index into `doc.pages` of the page holding the frame.                                                         |
| `lines`       | Placed lines in reading order; empty when the story has no paragraphs.                                                 |
| `hasOverflow` | `true` when text was left unplaced because the frame's content box ran out of height.                                 |
| `endCursor`   | `{ paragraphIndex, charOffset } \| null` where this frame stopped (see §3.1); `null` when the story was placed to its end. |

- The frame's **content box** is `frame.x + padding.left`, `frame.y + padding.top`, and
  `frame.width − padding.left − padding.right` × `frame.height − padding.top − padding.bottom`,
  each side clamped at zero.
- A line is placed only when its whole line box (`max(lineHeight × fontSize, ascent − descent)`
  tall) fits inside the content box. The first line that does not fit stops the frame and sets
  `hasOverflow` — a frame never paints outside its own box. Text after that point is dropped, not
  reported per line; the frame-level flag is the whole signal.
- Paragraph spacing collapses to `max(previous spaceAfterPt, next spaceBeforePt)` and is never
  applied at the top of a frame.
- Vertical alignment (`middle` / `bottom`) shifts each column's placed block independently inside
  its column box; columns that intersect an active text-wrap exclusion stay top-aligned so lines
  never shift onto an obstacle or away from the horizontal wrap segments they were broken against.
- A frame whose `storyId` names a missing story **throws** rather than emitting a warning.

### 3.1 Linked chains and the cursor

Text frames are chained by `nextFrameId`/`prevFrameId`; every frame of a chain shares one
`storyId` (the invariants enforce the symmetry). A chain is walked from the frame with no
`prevFrameId`, in link order, and text flows from frame to frame: each frame is filled from the
cursor the previous frame left, never from the start of the story again. Frames of a chain may sit
on different pages and may declare different `columns`, padding and wrap exclusions.

`endCursor` is the cursor a frame stopped at:

- `paragraphIndex` is a 0-based index into `story.paragraphs`.
- `charOffset` counts **code points** into that paragraph's text **as laid out** (after dynamic
  tokens were expanded), not UTF-16 code units and not the authored string when a token changed
  length.
- `null` means the frame placed the story to its end. `{ paragraphIndex: 0, charOffset: 0 }` is the
  start of the story. A frame with no text left reports `lines: []` and `endCursor: null`.

`hasOverflow` is chain-scoped: only the **last** frame of a chain sets it, and only when text
remains after that frame (`endCursor !== null`). A non-last frame that stops early reports
`hasOverflow: false` — it is a "continue in the next frame" marker, not an error. A standalone
frame is a chain of one and sets `hasOverflow` exactly as before.

A cycle in `nextFrameId` links cannot be represented by the schema and is rejected:
`layoutDocument` throws `text-frame chain contains a cycle: a → b → a` rather than looping. A
`nextFrameId` that names a missing frame (or a master-page frame, which is outside the chain graph)
ends the chain; it is not an error.

**Tokens across pages.** A paragraph is expanded once per layout pass, in the frame where it
*begins*, using that frame's page number; a later frame that continues the same paragraph reuses
the already-expanded text. So a paragraph split across pages shows the **first** page's
`{{pageNumber}}` in both halves, while a paragraph that begins on the second page shows the second
page's number. This rule is deliberate: expanding a paragraph twice would make the two halves
disagree about the same token.

Master-page text frames are laid out per page; they are not part of the chain graph (a link into
one ends a chain).

## 4. Lines

| field       | meaning                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------ |
| `x`         | Absolute page x of the line box's left edge, **including** the alignment offset.                  |
| `baselineY` | Absolute page y of the baseline.                                                                  |
| `widthPt`   | Natural width of the line, excluding the alignment offset and any trailing space dropped at the break. |
| `runs`      | Runs in visual (left-to-right) order; may be empty for an empty paragraph.                         |
| `decorations` | Underlines and strikeouts for this line (see §6); empty when nothing on the line is decorated.   |
| `paragraphIndex` | 0-based index into `story.paragraphs` of the paragraph this line belongs to. Identity, not geometry: every line of a paragraph carries it, including a continuation line placed in a later frame of a linked chain. The two engine-generated lines that are not story text — the drop cap and the continuation notice — carry the index of the paragraph they sit beside. Consumers that need paragraph boundaries (the screen-reader text in `apps/web/src/a11y/pageText.ts`) **read this field**; they must never re-derive a boundary from spacing, indents or `endCursor`, which is a second reading of what the engine already decided. |

For `align: "justify"`, only full lines are stretched: the last line of a paragraph and any line
ended by an explicit `\n` stay ragged. The stretch is carried in the `x` of the runs, so `widthPt`
remains the natural width while `runs[last].x + runs[last].widthPt` lands on the frame's right
content edge.

## 5. Runs

| field          | meaning                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- |
| `text`         | The glyph text of the run. Inter-word spaces are **not** included; the gap is implied by `x`.  |
| `x`            | Absolute page x of the run's first glyph.                                                      |
| `widthPt`      | Advance width of `text` at this run's size, in points.                                          |
| `fontSizePt`   | The point size `text` was shaped and measured at. A renderer draws at this size and never recovers it from `widthPt`. |
| `resolvedFace` | The `FontFaceInfo` (`family`, `weight`, `style`, `file`, `postscriptName`, `unitsPerEm`) that produced the advances. |
| `style`        | The run's fully resolved character formatting: `fontFamily`, `fontSizePt`, `fontWeight`, `italic`, `underline`, `strikethrough`, `color`. |

`resolvedFace` is the **resolved** face, not the requested one: the registry's deterministic
fallback chain may have substituted a different weight or style. A renderer embeds and draws with
`resolvedFace.file`, so the canvas and the PDF always use the binary the layout measured.
`style` is the same cascade's character output (`resolveRunStyle` in `@opub/core`), including
fields the layout does not otherwise use on a line (colour, underline, strikethrough); renderers
read it instead of inventing per-attribute defaults.

Consequence of spaces not being part of a run: text extracted by concatenating `runs[*].text` loses
inter-word spaces. Consumers that need the string must re-join runs with a space, or take the text
from the document model.

## 6. Decorations

`LayoutLine.decorations` holds the drawable rules for the line, produced by
`decorationSegments(line, runBox, font, style)` and merged by `mergeAdjacentDecorations` (both
exported from `@opub/layout`, `packages/layout/src/decorate.ts`).

`DecorationSegment`:

| field         | meaning                                                                     |
| ------------- | --------------------------------------------------------------------------- |
| `kind`        | `"underline"` or `"strikethrough"`.                                          |
| `xStartPt`    | Absolute page x of the left end.                                             |
| `xEndPt`      | Absolute page x of the right end; always ≥ `xStartPt`.                       |
| `yPt`         | Absolute page y of the rule's **centre line**.                               |
| `thicknessPt` | Stroke thickness in points; always > 0.                                      |
| `color`       | `#RRGGBB`/`#RRGGBBAA` stroke colour, taken from the run's resolved style.    |

A renderer strokes from `yPt − thicknessPt / 2` to `yPt + thicknessPt / 2`.

Geometry comes from the face:

- underline — `post.underlinePosition` (normally negative, below the baseline) and
  `post.underlineThickness`, in font units, scaled by `unitsPerEm` and the run's size;
- strikethrough — `OS/2.yStrikeoutPosition` (normally positive, above the baseline) and
  `OS/2.yStrikeoutSize`.

Y-up font positions become y-down page coordinates via `yPt = baselineY − position`.

**Fallback when a table entry is missing.** fontkit reports an absent table as `0`, so a
non-positive thickness, a non-negative underline position or a non-positive strikeout position is
treated as missing and the em-relative fallback below is used instead. The minimum thickness
applies to every segment, including one computed from a real table entry.

<!-- fallback-metrics
underlinePositionEm: -0.1
underlineThicknessEm: 0.05
strikethroughPositionEm: 0.25
strikethroughThicknessEm: 0.05
minThicknessPt: 0.1
-->

**Merging.** Runs are a shaping boundary, not a typographic one. Two decorations of the same kind
from the **same run or consecutive runs on the line** that agree on `yPt` and `thicknessPt`
(within 1e-6) merge into one segment spanning both boxes — including the inter-word gap between
them, and including the split segments a justified line produces for one run. A run without the
decoration breaks the span, and a different size or face (which moves the rule) starts a new
segment. Output order is fixed: all underlines first, then all strikeouts, each ascending in
`xStartPt`.

**Line breaks split decorations.** A decorated run that wraps produces one segment per line; there
is no segment spanning two lines.

## 7. Tables

`LayoutResult.tables` places the text of every `TableObject` on every page that paints it (a master
table appears once per page that names the master), in document order, then object order.

| field                 | meaning                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------- |
| `tableId`             | `id` of the `TableObject` this layout belongs to.                                          |
| `pageIndex`           | 0-based index into `doc.pages` of the page holding the table.                              |
| `cells`               | Cells with non-empty text, in row-major order.                                            |
| `cells[].row`         | 0-based row inside the table.                                                              |
| `cells[].column`      | 0-based column inside the table.                                                           |
| `cells[].runs`        | The cell's glyph runs. A cell never wraps, so this is normally one run.                     |
| `cells[].widthPt`     | Total advance of the cell text, points; alignment is already applied to `runs[*].x`.        |
| `cells[].baselineY`   | Absolute page y of the baseline, points.                                                    |

Cell text is authored as a plain string, so unlike body runs its single run keeps its inter-word
spaces. Padding and alignment (`left`, `center`, `right`) are resolved here, using
`TABLE_CELL_PADDING_PT`; the renderer draws `runs[*].x`, `runs[*].fontSizePt` and `baselineY` as
given and never measures the string.

## 8. Invariants

These hold for every result and are what the consumers are allowed to rely on:

1. **Deterministic ordering.** `frames` is ordered by `pageIndex`, then by object order within the
   page; `lines` is reading order top to bottom; `runs` is visual left-to-right; `decorations`
   is underline-then-strikethrough, each ascending in `xStartPt`. No `Object.keys` walk contributes
   to ordering. The same document and registry produce a byte-identical result in every process.
2. **Finite numbers.** Every numeric field is a finite `number` — never `NaN`, never `±Infinity` —
   and is rounded to 6 decimals.
3. **Runs name loaded faces.** Every `runs[*].resolvedFace.file` is a face file the supplied
   `FontRegistry` actually loaded (it is the `file` the binary was registered under), so an exporter
   can always embed the exact binary the layout measured.
4. **Nothing escapes the frame.** Every placed line's box lies inside its frame's content box, with
   the single exception of a single glyph that is wider than the column (the breaker places it
   anyway rather than emit a zero-width line). Overflow is reported through `hasOverflow`.
5. **Purity.** `layoutDocument` never mutates the document or the registry; laying out twice
   produces deep-equal results.
6. **Decorations are derived, never invented.** A line has no decoration unless some run on it
   resolves `underline`/`strikethrough` to `true`; a segment's `xStartPt`/`xEndPt` are within the
   line's run extent.

## 9. Shape vertex geometry

Shape vertices are not part of `LayoutResult` (they are not text), but they follow the same rule:
one authority, both renderers. `starVertices(shape)` in `packages/layout/src/star-geometry.ts`
returns the star's vertices in page space (+y down, points). `tests/star-geometry-parity.test.ts` pins
it vertex-for-vertex to what the canvas paints, so migrating `apps/web` (a separate slice) cannot
move a point. The PDF exporter cannot import `@opub/layout` at runtime — `packages/pdf/test/parity.test.ts`
guards against a second layout engine — so its star loop can only move once shape geometry travels
through `LayoutResult`, which is the remaining #51 work.

- **Count and order.** `2 × starPoints` vertices, alternating outer (first) and inner, walking
  clockwise from 12 o'clock. The first vertex has the smallest page y for an unrotated shape.
- **Radius.** The shape is inscribed in its `width` × `height` box and centred in it; outer
  vertices sit on that ellipse (`width/2`, `height/2`), inner vertices at
  `starInnerRadiusRatio ×` those radii. A non-square frame stretches the star rather than clipping
  it, so every vertex lies inside the box before rotation.
- **Rotation.** `rotationDeg` is clockwise about the frame centre, the page convention for every
  other object. A rotation never changes a vertex's distance from the centre.
- **Invalid geometry is empty, not invented.** A point count outside 3..50 (or non-integer), a
  ratio outside `(0, 1)`, a non-positive/non-finite frame or a non-finite rotation returns `[]`;
  the caller skips painting and `validateDocument` is what reports the document.
