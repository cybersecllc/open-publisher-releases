import { expect, test, type Page } from "@playwright/test";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
  type PDFPage,
} from "pdf-lib";

import {
  collectConsoleErrors,
  inspectDownload,
  openEditor,
  openExportDialog,
  pageCanvas,
} from "./helpers";

/**
 * A bolded word must reach the exported PDF in the bold face (#178), end to end in the real
 * browser: bold one word in the starter body frame through the Inspector's character controls,
 * export through the real dialog, then decode the file the browser saved.
 *
 * The assertion is about the PDF's own bytes — its content stream's text operators and the page's
 * `/Font` resources — not about pdf.js text items. pdf.js *merges* consecutive runs that share a
 * face into one item, so a whole-line lookup can never see the bold word's face (that word is not
 * part of the body item); `packages/pdf/test/run-face.test.ts` proves the same claim at the
 * exporter's own boundary, and this spec proves it on what a user actually downloads.
 *
 * The exporter draws one text operator per layout run, selecting `resolvedFace.file` per run, so
 * the bold word is its own operator naming the bold font resource and its neighbour names the
 * regular one — on the same baseline. The starter document's title is already bold at 30 pt, so
 * "the PDF contains Inter-Bold" would pass even if the body run were wrong; the assertion therefore
 * looks for a *baseline that carries both faces* and checks which face the bold word's operator
 * selected.
 */

/** The starter body story's frame — the multi-line story every user sees on first paint. */
function bodyFrame(page: Page) {
  return pageCanvas(page).locator('g[data-object-id="body-frame"]');
}

/** One `BT … ET` text operator of a page's decoded content stream. */
interface TextOp {
  /** The `/F…` font resource name the operator selected, without the slash. */
  readonly fontKey: string;
  readonly sizePt: number;
  readonly xPt: number;
  readonly yPt: number;
}

/** Decoded content stream of one page, as the PDF operators the exporter wrote. */
function contentStream(pdf: PDFDocument, pageIndex = 0): string {
  const contents = pdf.getPage(pageIndex).node.Contents();
  if (contents === undefined) return "";
  const streams: PDFRawStream[] = [];
  const collect = (value: unknown): void => {
    const resolved = value instanceof PDFRef ? pdf.context.lookup(value) : value;
    if (resolved instanceof PDFRawStream) streams.push(resolved);
  };
  if (contents instanceof PDFArray) contents.asArray().forEach(collect);
  else collect(contents);
  const decoder = new TextDecoder("latin1");
  return streams.map((stream) => decoder.decode(decodePDFRawStream(stream).decode())).join("\n");
}

/** The page's text-showing operators, in the order the exporter wrote them. */
function textOps(pdf: PDFDocument, pageIndex = 0): TextOp[] {
  const ops: TextOp[] = [];
  for (const block of contentStream(pdf, pageIndex).matchAll(/BT([\s\S]*?)ET/g)) {
    const body = block[1] ?? "";
    const font = /\/(\S+) (\S+) Tf/.exec(body);
    const position = /1 0 0 1 (\S+) (\S+) Tm/.exec(body);
    if (font === null || position === null) continue;
    ops.push({
      fontKey: font[1] as string,
      sizePt: Number(font[2]),
      xPt: Number(position[1]),
      yPt: Number(position[2]),
    });
  }
  return ops;
}

/** The PDF's `BaseFont` for a font resource, e.g. `/Inter-Bold-7572` (pdf-lib appends a tag). */
function baseFontName(page: PDFPage, fontKey: string): string {
  const fontDict = page.node.Resources()?.lookup(PDFName.of("Font"), PDFDict);
  if (fontDict === undefined) throw new Error("the page has no /Font resources");
  const entry = PDFName.of(fontKey);
  if (!fontDict.has(entry)) throw new Error(`the page has no font resource /${fontKey}`);
  const base = fontDict.lookup(entry, PDFDict).get(PDFName.of("BaseFont"));
  if (base === undefined) throw new Error(`font resource /${fontKey} declares no BaseFont`);
  return String(base);
}

/** A `BaseFont` name without its leading slash and pdf-lib's random tag: `/Inter-Bold-7572`. */
function baseFontStem(baseFont: string): string {
  return baseFont.replace(/^\//, "").replace(/-\d+$/, "");
}

/**
 * The page's text operators grouped by baseline, each group left-to-right.
 *
 * A line is one baseline in this export (`drawLine` paints every run of a `LayoutLine` at that
 * line's y), so a group is exactly one rendered line.
 */
function linesByBaseline(ops: readonly TextOp[]): TextOp[][] {
  const byBaseline = new Map<string, TextOp[]>();
  for (const op of ops) {
    const key = op.yPt.toFixed(3);
    const line = byBaseline.get(key);
    if (line === undefined) byBaseline.set(key, [op]);
    else line.push(op);
  }
  return [...byBaseline.values()].map((line) => [...line].sort((a, b) => a.xPt - b.xPt));
}

test("a bolded word exports in the bold face, next to a regular body run (#178)", async ({
  page,
}) => {
  const errors = collectConsoleErrors(page);

  await openEditor(page);

  // 1. Bold one word of the body story through the inline editor and the character controls.
  const textObject = bodyFrame(page);
  await expect(textObject).toHaveCount(1);
  const box = await textObject.boundingBox();
  expect(box).not.toBeNull();
  const x = (box?.x ?? 0) + (box?.width ?? 0) / 2;
  const y = (box?.y ?? 0) + Math.min((box?.height ?? 0) / 2, 8);
  await page.mouse.dblclick(x, y);

  const input = page.getByTestId("text-edit-input");
  await expect(input).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("text-caret")).toBeVisible();

  // The story's first word. Ctrl+Home is a plain textarea move (the overlay only intercepts
  // modifiers-free caret keys), and Ctrl+Shift+ArrowRight extends the selection one word.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+Shift+ArrowRight");
  await expect(page.getByTestId("text-selection-rect").first()).toBeVisible();

  // With a selection open the character controls format exactly those characters.
  await page.getByTestId("character-bold").click();
  await expect(page.getByTestId("character-bold")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("character-scope")).toHaveText(
    "Applies to the selected characters.",
  );

  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);

  // The canvas repaints the bolded word and leaves the rest of the story at 400. This is the same
  // edit the export reads; it only proves the command landed, not the PDF.
  await expect
    .poll(
      async () =>
        textObject
          .locator("text")
          .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("font-weight"))),
      { timeout: 30_000 },
    )
    .toEqual(expect.arrayContaining(["700", "400"]));

  // 2. Export through the real dialog and decode the file the browser saved.
  await openExportDialog(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByTestId("export-submit").click();
  const result = await inspectDownload(await downloadPromise);
  expect(result.suggested).toMatch(/\.pdf$/);
  expect(result.pageCount).toBe(1);

  // 3. Read the content stream's text operators and the page's font resources.
  const pdf = await PDFDocument.load(result.bytes);
  const ops = textOps(pdf);
  expect(ops.length).toBeGreaterThan(1);

  const lines = linesByBaseline(ops);
  const labelled = lines.map((line) => ({
    line,
    faces: line.map((op) => baseFontStem(baseFontName(pdf.getPage(0), op.fontKey))),
  }));

  // The body story is the only 12 pt text on the page (the title is 30 pt, the master footer 9 pt),
  // and its first line is the topmost of those baselines — in PDF coordinates, the largest y.
  const bodyLines = labelled
    .filter((entry) => entry.line.every((op) => op.sizePt === 12) && entry.line.length > 1)
    .sort((a, b) => b.line[0]!.yPt - a.line[0]!.yPt);
  expect(bodyLines.length).toBeGreaterThan(0);

  const [firstLine] = bodyLines as [(typeof bodyLines)[number]];
  // The bolded word is the story's first word, so it is the line's leftmost operator; the operator
  // to its right is the next body run of the same line. These two assertions are the issue's claim:
  // the bold run selects the bold face and its neighbouring body run selects the regular one.
  expect(firstLine.faces[0]).toBe("Inter-Bold");
  expect(firstLine.faces[1]).toBe("Inter-Regular");

  // And the bold face is confined to that one word: exactly one rendered line carries two faces
  // (the title line is uniformly bold, so it can never make this pass on its own).
  const mixed = labelled.filter((entry) => new Set(entry.faces).size > 1);
  expect(mixed.map((entry) => entry.faces)).toHaveLength(1);
  expect(mixed[0]!.faces).toEqual(firstLine.faces);

  expect(errors).toEqual([]);
});
