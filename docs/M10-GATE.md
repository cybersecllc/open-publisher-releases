# Gate M10 assessment — v2.0 accessibility, migration and print packaging (#498)

Assessed on `main` at `90619af` (2026-12-27) and re-assessed at `90c2058`, after PRs #619, #621 and
#623 and the closure commit #624 that closed
[#498](https://github.com/cybersecllc/open-publisher/issues/498) and
[#496](https://github.com/cybersecllc/open-publisher/issues/496) on 2026-12-27. Each criterion from
[`MILESTONES.md` M10](MILESTONES.md) and
[issue #498](https://github.com/cybersecllc/open-publisher/issues/498) is listed with the evidence that decides it. Evidence is a merged PR, a named test or command output —
never an intention. Every number below was measured in this checkout; nothing is copied from a PR body.

Reproduce the M10-specific coverage with:

```
pnpm exec vitest run packages/core/src/pubImport.test.ts packages/core/test/pub-hardening.test.ts \
  packages/core/test/pub-layout-pdf.test.ts packages/core/src/printPackage.test.ts \
  apps/web/src/export/printPackage.test.ts packages/pdf/test/tags.test.ts \
  tests/unit/io-pub-import.test.ts packages/core/test/metadata-alttext.test.ts
```

## Verdict

**Gate M10 is closed (2026-12-27) on the four deliverable issues, with two limits named rather than
hidden.** The operator sample that blocked [#496](https://github.com/cybersecllc/open-publisher/issues/496) turned out
not to be needed: a public corpus of genuine Publisher files exists under Apache-2.0 (Apache POI's
`test-data/publisher`), it is now committed as fixtures, and it immediately exposed two real defects
that the synthetic container could not — a container bug that refused **every** real file (PR #619) and
a decoder that produced empty text frames because it did not understand Publisher's `CHNKINK ` chunk
directory (PR #621, which now recovers the document's actual words). Page and frame geometry followed
in #623, #640 and #643, run character formatting in #688 and text colour in #691; what remains
(paragraph formatting) is named in warnings and asserted as limits on row 3.

| # | Criterion | Status | Evidence |
| --- | --- | --- | --- |
| 1 | M10.1 accessible / tagged PDF export, document metadata, image alt text (#494) | **Met** | #561/#563/#564 set `/MarkInfo << /Marked true >>`, a `/StructTreeRoot` with a `/Document` element, `/P` per laid-out text block, `/Figure` with `/Alt` per alt-text image, a `/ParentTree` and each page's `/StructParents`. #616 added `Document → Table → TR → TD`, with every painted cell's text inside a `/TD` marked-content sequence, merge anchors carrying `/ColSpan`/`RowSpan` and covered grid positions emitting no cell. `packages/pdf/test/tags.test.ts` (13 tests) reads the bytes back with pdf-lib and asserts the nesting, the MCID-to-`/TD` parent-tree resolution, the marked-content wrapper around real `BT`/`ET` operators, tagged determinism and that `tagged: false` writes no structure objects at all. Untagged byte-identity across #616 was checked against `origin/main` by hashing the same untagged export before and after (`45491aa2…76fe`, both trees). |
| 1b | Structure tagging is complete for every object type | **Met with documented limits** | Tables, paragraphs, alt-text figures, headings (`/H1`–`/H6`, from a paragraph style named `Heading N`) and lists (`/L` with one `/LI` per list paragraph) are tagged (headings and lists since PR #620; `packages/pdf/test/tags.test.ts` is 35 tests). Since #639 a table's leading `headerRows` rows tag as `/TH` with `/Scope /Column` inside `/THead` and the remaining rows as `/TD` inside `/TBody`; since #642 each painted shape sits in an `/Artifact BMC … EMC` sequence with no structure element, and since #644 the print marks do too. Not tagged, and stated in `packages/pdf/src/tags.ts`'s header comment: no `/Lbl` list labels, no nested lists, reading-order correction, `/ActualText`, and `/Scope` values other than `/Column`. Nothing here claims PDF/UA or WCAG conformance. |
| 2 | M10.2 pack-and-go print package (#495) | **Met** | #560/#565: `packPrintPackage` in `packages/core/src/printPackage.ts` with the app action in `apps/web/src/export/`. `packages/core/src/printPackage.test.ts` (9 tests) and `apps/web/src/export/printPackage.test.ts` cover the archive contents, a blocking preflight report refusing with `producePdf` never called, and a deterministic manifest. |
| 3 | M10.3a `.pub` conversion pipeline (#496) | **Met on genuine files for containers, text, page size, frame placement, run character formatting and text colour; paragraph formatting still approximated** | #566 converted pages, text frames, runs and rasters into a Zod-valid `Document` plus a warning list; #604 hardened the container reader (one 64 MiB extracted-byte budget refusing as `pub-stream-too-large`, `MAX_PUB_STREAM_COUNT` 4096 as `pub-too-many-sectors`, `MAX_PUB_DIRECTORY_ENTRIES` 8192 and depth 32 as `pub-corrupt-directory`); `packages/core/test/pub-hardening.test.ts` is 25 tests over byte-built corrupt containers. #615 added `packages/core/test/pub-layout-pdf.test.ts`, which converts a synthetic `.pub` carrying one raster image and asserts schema validity, layout with finite positive line geometry, a PDF that `PDFDocument.load` accepts at the expected page count, and byte-identical output on a second convert→layout→export pass. **Real input (PR #619, #621):** three unmodified Apache POI `.pub` files are committed as fixtures (Apache-2.0, `packages/core/test/fixtures/pub/README.md`); PR #619 fixed a container bug that refused *every* genuine file (real writers put the first FAT sector at sector 0, which the reader skipped as padding), and PR #621 decodes Publisher's real `CHNKINK ` chunk directory, so `TEXT` chunks come back as UTF-16LE story text — `packages/core/test/pub-real-decode.test.ts` (16 tests) asserts each recovered run's characters occur in the file's own bytes and that the sample's paragraphs return verbatim. PR #623 then takes the page size from the file itself (`decodePubPageGeometry`: the 95/97/2000 `DOCUMENT` chunk and the 2002+ `DOCUMENT_SIZE` block, EMU → points), so all three fixtures import at their own A4 size (595.28 × 841.89 pt) — `packages/core/test/pub-page-geometry.test.ts` (9 tests), where restoring the old hardcoded 612 fails the A4 assertion. **Frame placement (#640, #643):** `decodeEscherShapes` reads the OfficeArt `ClientAnchor` EMU bounds (property ids 0x2001–0x2004, page-centre relative), `decodeContentsShapeBlocks` the 95/97 `Contents` text-box blocks for a file with no Escher stream, and the Quill `SYID`/`STRS` chunks split the recovered text so each story sits at the rectangle whose shape declares its story id — `packages/core/test/pub-frame-geometry.test.ts` asserts the frames equal the raw EMU bounds converted against the page centre, `packages/core/test/pub-story-mapping.test.ts` asserts each story's paragraphs land on its own shape, and `frame-geometry-approximated` fires only on the stacked fallback. **Character formatting (#688):** bold, italic, underline, font size and font face are decoded from the `STSH` entry-0 defaults, the `FDPC` run spans and the `FONT` table; `packages/core/test/pub-real-decode.test.ts` asserts the fixtures' bold+italic 20 pt Arial runs, the underlined hyperlink run and `Simple.pub`'s inherited 10 pt Times New Roman. **Text colour (#691):** the 2k `0x2e` reference and the 2k2 `0x44` container resolve through the Quill `PL ` chunk (`0x44` child value → PL entry → palette slot) and the Contents palette (`0x11d`/`0x47` record for 95/97/2000, chunk type `0x5c` for 2002+, stored BGR) to `#0066ff` for both fixtures' hyperlink runs, while default runs carry no colour — `packages/core/test/pub-real-decode.test.ts` asserts the exact hex values with the fixture bytes in a comment. **Still not decoded:** paragraph formatting (`FDPP` — all three fixtures carry only empty FDPP style blocks of size 4, so nothing can be tested from them) and the remaining layout tables; the skipped chunk types are named in `chunk-payload-unsupported`. `page-geometry-approximated` fires only for a stream whose page size cannot be read, and the fixtures assert it does *not* fire. |
| 4 | M10.3b `.pub` import UI and report dialog (#497) | **Met** | #573 (merged as `e02c0a9`) with `tests/unit/io-pub-import.test.ts` (5 tests: the converted document replaces the working one and every warning is listed; a corrupt file leaves the open document untouched and shows a plain-English error) and `tests/e2e/pub-import.spec.ts` driving File → Import Microsoft Publisher through the real file chooser in CI. |
| 5 | Full verification chain green | **Met locally** | `pnpm fonts:verify` → `Font verification passed: 28 faces match the manifest.`; `pnpm typecheck`, `pnpm lint`, `pnpm format:check` → clean; `pnpm test` → **300 files / 3467 tests passed**; `pnpm build` → `✓ built in 2.77s` (chunk-size and dynamic-import advisories only). |
| 6 | Playwright green on Linux CI, Windows CI green | **Met in CI** | Both lanes have been green on every M10 PR merged this week, including #612, #613, #614, #615 and #616. The M10 result is quoted from the CI job; this host also carries a private Chromium library prefix under the agent home (built 2026-12-25, recipe in the `playwright-pixel-lane` skill), so the e2e lane can be run locally too. |
| 7 | CycloneDX SBOM and `SHA256SUMS.txt` in the Windows release | **Met (rehearsed)** | #567; [#511](https://github.com/cybersecllc/open-publisher/issues/511) closed on `workflow_dispatch` with `DRY_RUN: true` (run [51972252849](https://github.com/cybersecllc/open-publisher/actions/runs/51972252849), conclusion success), which wrote and cross-checked both without publishing. |

## Gate status: closed

**Nothing blocked the gate, and nothing blocks it now.** #498 and #496 both closed on 2026-12-27
(#624). The `.pub` importer now reads genuine Microsoft files: the container opens, the `CHNKINK ` chunk directory decodes, and `TEXT` chunks come back as the document's
own words (`packages/core/test/pub-real-decode.test.ts`, `packages/core/test/pub-real-fixtures.test.ts`).
The limits that remain are stated and mechanised as warnings, not silently accepted:
`chunk-payload-unsupported` (paragraph formatting and the other non-text chunks that remain are
named and skipped), and `page-geometry-approximated` for a file whose page size cannot be
read. Frame rectangles and per-story placement are decoded since #640 and #643, and run character
formatting — bold, italic, underline, size, font face — since #688; nothing in the delivered M10.3a
contract promises full formatting fidelity from a proprietary format, and the report tells the user
exactly what was lost.

## Known limits, accepted rather than hidden

- Tagged tables carry `/TH` with `/Scope /Column` for the leading `headerRows` rows inside `/THead`
  and `/TD` inside `/TBody` for the rest (since #639); list items have no `/Lbl` and no nested
  lists; shapes and print marks are marked `/Artifact` (since #642 and #644).
  `tagged: false` remains the byte-stable historical
  path. Headings (`/H1`–`/H6`) and lists (`/L` → `/LI`) are tagged since PR #620.
- The `.pub` importer is best-effort by design: WordArt, OLE objects and exotic fills become warnings,
  not errors — and from a real file the page size, frame rectangles (Escher `ClientAnchor` or the
  95/97 `Contents` blocks) and per-story placement (`SYID`/`STRS`) are read (#640, #643) and run
  character formatting (bold, italic, underline, size, font face) since #688 and text colour since #691
  (`0x2e`/`0x44` through the `PL ` chunk and the Contents palette) — but paragraph formatting (`FDPP`)
  is not, and the three fixtures carry only empty FDPP blocks, so imported runs can lack the original
  paragraph layout.
- The pixel and e2e gates are **decided in CI**, and that is what the rows above cite. They can also
  be run on this host with the private Chromium library prefix row 6 names (verified 2027-01-01:
  `chromium 161.0.8219.4` launches and paints; without `LD_LIBRARY_PATH` pointing at that prefix the
  headless shell exits 127 on `libatk-1.0.so.0`), so a local run is a debugging aid rather than the
  evidence a criterion rests on.
